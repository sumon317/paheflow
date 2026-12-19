//! Pure-Rust MPEG-TS to MP4 (ISOBMFF `+faststart`) stream multiplexer.
//!
//! Demuxes H.264/AVC video and AAC (ADTS) audio from a 188-byte MPEG-2
//! Transport Stream without invoking external binaries (`ffmpeg`), writes sample
//! payloads sequentially into a temporary `mdat` buffer file to keep memory
//! usage low on mobile devices, and emits a standard `+faststart` MP4 (`ftyp` +
//! `moov` + `mdat`).

use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

const TS_PACKET_SIZE: usize = 188;
const IO_BUF_CAPACITY: usize = 2 * 1024 * 1024;
const TS_SYNC_BYTE: u8 = 0x47;
const VIDEO_TIMESCALE: u32 = 90_000;
const MOVIE_TIMESCALE: u32 = 1_000;
const PTS_WRAP_MODULO: u64 = 1u64 << 33;

const STREAM_TYPE_H264: u8 = 0x1B;
const STREAM_TYPE_AAC_ADTS: u8 = 0x0F;

const AAC_SAMPLE_RATES: [u32; 13] = [
    96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000, 12_000, 11_025, 8_000,
    7_350,
];

#[derive(Clone, Debug)]
struct SampleMeta {
    offset: u64,
    size: u32,
    dts: u64,
    cts_offset: i64,
    is_sync: bool,
}

#[derive(Clone, Debug)]
struct ChunkRun {
    first_chunk: u32,
    samples_per_chunk: u32,
}

struct TrackBuild {
    track_id: u32,
    timescale: u32,
    duration_ticks: u64,
    start_delay_ms: u64,
    samples: Vec<SampleMeta>,
    chunk_offsets: Vec<u64>,
    chunk_runs: Vec<ChunkRun>,
    avg_bitrate: u32,
    max_bitrate: u32,
}

struct VideoConfig {
    width: u16,
    height: u16,
    sps: Vec<Vec<u8>>,
    pps: Vec<Vec<u8>>,
    profile_idc: u8,
    chroma_format_idc: u8,
    bit_depth_luma_minus8: u8,
    bit_depth_chroma_minus8: u8,
}

#[derive(Clone)]
struct AudioConfig {
    sample_rate: u32,
    channels: u8,
    audio_specific_config: [u8; 2],
}

#[derive(Default)]
struct PidBuffer {
    active: bool,
    buf: Vec<u8>,
}

struct TimestampNormalizer {
    last_raw: Option<u64>,
    wrap_offset: u64,
    discont_offset: i64,
    last_normalized: Option<u64>,
    default_step: u64,
}

impl TimestampNormalizer {
    fn new(default_step: u64) -> Self {
        Self {
            last_raw: None,
            wrap_offset: 0,
            discont_offset: 0,
            last_normalized: None,
            default_step,
        }
    }

    fn normalize(&mut self, raw_ts: u64) -> u64 {
        let mut unwrapped = raw_ts + self.wrap_offset;
        if let Some(prev_raw) = self.last_raw {
            // Detect 33-bit PCR/PTS wraparound (~26.5 hours at 90 kHz).
            if prev_raw > raw_ts && (prev_raw - raw_ts) > (PTS_WRAP_MODULO / 2) {
                self.wrap_offset += PTS_WRAP_MODULO;
                unwrapped = raw_ts + self.wrap_offset;
            } else if unwrapped as i64 + self.discont_offset + (VIDEO_TIMESCALE as i64)
                < self.last_normalized.unwrap_or(0) as i64
            {
                // Discontinuity reset (e.g. stitched segment timeline reset).
                let target = self.last_normalized.unwrap_or(0) + self.default_step;
                self.discont_offset = target as i64 - unwrapped as i64;
            }
        }
        self.last_raw = Some(raw_ts);
        let adjusted = (unwrapped as i64 + self.discont_offset).max(0) as u64;
        let monotonic = match self.last_normalized {
            Some(prev) if adjusted < prev => prev,
            _ => adjusted,
        };
        self.last_normalized = Some(monotonic);
        monotonic
    }
}

/// Removes the wrapped file when dropped, including while unwinding from a
/// panic, so temporary mux artifacts never outlive a failed remux.
struct RemoveOnDrop(Option<PathBuf>);

impl RemoveOnDrop {
    fn new(path: PathBuf) -> Self {
        Self(Some(path))
    }
}

impl Drop for RemoveOnDrop {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = fs::remove_file(path);
        }
    }
}

/// Remuxes an MPEG-2 Transport Stream (`.ts`) containing H.264 video and/or
/// AAC ADTS audio into a `+faststart` MP4 file (`ftyp` + `moov` + `mdat`).
///
/// Cancellation is polled via `stop_signal` throughout both demuxing and final
/// `mdat` assembly. On cancellation or unsupported stream types, temporary files
/// are cleaned up and an `Err` is returned so callers may fall back.
pub fn remux_ts_to_mp4(
    ts_path: &Path,
    mp4_path: &Path,
    stop_signal: &AtomicBool,
) -> Result<(), String> {
    if stop_signal.load(Ordering::Relaxed) {
        return Err("Cancelled by user".to_string());
    }

    let ts_file = File::open(ts_path)
        .map_err(|e| format!("Native muxer failed to open TS {:?}: {}", ts_path, e))?;
    let mut reader = BufReader::with_capacity(IO_BUF_CAPACITY, ts_file);

    let mdat_tmp_path = mp4_path.with_extension("mdat.tmp");
    if mdat_tmp_path.exists() {
        let _ = fs::remove_file(&mdat_tmp_path);
    }
    let _mdat_guard = RemoveOnDrop::new(mdat_tmp_path.clone());

    let result = remux_inner(&mut reader, &mdat_tmp_path, mp4_path, stop_signal);
    if result.is_err() {
        let _ = fs::remove_file(mp4_path);
    }
    result
}

/// Streams ordered HLS `.ts` segment files (`000000.ts`, `000001.ts`, ...)
/// directly into the native `+faststart` MP4 muxer without writing an
/// intermediate concatenated `.ts` file to disk.
pub fn remux_segments_to_mp4(
    temp_dir: &Path,
    total_segments: usize,
    mp4_path: &Path,
    stop_signal: &AtomicBool,
) -> Result<(), String> {
    if stop_signal.load(Ordering::Relaxed) {
        return Err("Cancelled by user".to_string());
    }
    if total_segments == 0 {
        return Err("No segments to remux".to_string());
    }

    let chain = SegmentChainReader::new(temp_dir, total_segments);
    let mut reader = BufReader::with_capacity(IO_BUF_CAPACITY, chain);

    // Keep the temporary mdat beside the cached fragments instead of the
    // destination folder: the destination then only ever holds the final MP4,
    // instead of a full second copy of the episode during muxing.
    let mdat_tmp_path = temp_dir.join(".paheflow_mdat.tmp");
    if mdat_tmp_path.exists() {
        let _ = fs::remove_file(&mdat_tmp_path);
    }
    let _mdat_guard = RemoveOnDrop::new(mdat_tmp_path.clone());

    let result = remux_inner(&mut reader, &mdat_tmp_path, mp4_path, stop_signal);
    if result.is_err() {
        let _ = fs::remove_file(mp4_path);
    }
    result
}

struct SegmentChainReader {
    temp_dir: PathBuf,
    total_segments: usize,
    next_idx: usize,
    current: Option<File>,
}

impl SegmentChainReader {
    fn new(temp_dir: &Path, total_segments: usize) -> Self {
        Self {
            temp_dir: temp_dir.to_path_buf(),
            total_segments,
            next_idx: 0,
            current: None,
        }
    }
}

impl Read for SegmentChainReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        loop {
            if let Some(ref mut file) = self.current {
                let n = file.read(buf)?;
                if n > 0 {
                    return Ok(n);
                }
                self.current = None;
            }
            if self.next_idx >= self.total_segments {
                return Ok(0);
            }
            let seg_path = self.temp_dir.join(format!("{:06}.ts", self.next_idx));
            self.next_idx += 1;
            let file = File::open(&seg_path).map_err(|e| {
                std::io::Error::new(
                    e.kind(),
                    format!("Missing fragment {:06}.ts: {}", self.next_idx - 1, e),
                )
            })?;
            self.current = Some(file);
        }
    }
}

fn remux_inner<R: Read>(
    reader: &mut BufReader<R>,
    mdat_tmp_path: &Path,
    mp4_path: &Path,
    stop_signal: &AtomicBool,
) -> Result<(), String> {
    let mdat_file = File::create(mdat_tmp_path).map_err(|e| {
        format!(
            "Native muxer failed to create temp mdat {:?}: {}",
            mdat_tmp_path, e
        )
    })?;
    let mut mdat_writer = BufWriter::with_capacity(IO_BUF_CAPACITY, mdat_file);

    let mut demux = TsDemuxer::new(&mut mdat_writer);
    let mut pkt = [0u8; TS_PACKET_SIZE];
    let mut pkt_count: usize = 0;

    if !seek_to_first_sync(reader, &mut pkt)? {
        return Err("Empty or invalid MPEG-TS stream (no sync byte 0x47)".to_string());
    }
    demux.process_packet(&pkt)?;
    pkt_count += 1;

    while read_next_ts_packet(reader, &mut pkt)? {
        if pkt_count.is_multiple_of(4096) && stop_signal.load(Ordering::Relaxed) {
            return Err("Cancelled by user".to_string());
        }
        demux.process_packet(&pkt)?;
        pkt_count += 1;
    }

    demux.flush()?;
    let mdat_payload_len = demux.mdat_pos;
    let video_cfg = demux.build_video_config();
    let audio_cfg = demux.audio_cfg;
    let video_samples = demux.video_samples;
    let audio_samples = demux.audio_samples;

    mdat_writer
        .flush()
        .map_err(|e| format!("Failed flushing temp mdat: {}", e))?;
    drop(mdat_writer);

    let (video_track, audio_track) = build_tracks(video_samples, audio_samples, &audio_cfg)?;

    if video_track.is_none() && audio_track.is_none() {
        return Err("No supported H.264 video or AAC audio tracks found in TS".to_string());
    }
    if video_track.is_some() && video_cfg.is_none() {
        return Err("H.264 video track is missing SPS/PPS headers".to_string());
    }
    if audio_track.is_some() && audio_cfg.is_none() {
        return Err("AAC audio track is missing ADTS configuration".to_string());
    }

    let ftyp = build_ftyp();
    let movie_duration_ms = [
        video_track
            .as_ref()
            .map(|t| t.start_delay_ms + ticks_to_ms(t.duration_ticks, t.timescale))
            .unwrap_or(0),
        audio_track
            .as_ref()
            .map(|t| t.start_delay_ms + ticks_to_ms(t.duration_ticks, t.timescale))
            .unwrap_or(0),
    ]
    .into_iter()
    .max()
    .unwrap_or(0);

    // Pass 1: measure moov size with initial 32-bit chunk offsets.
    let probe_moov = build_moov(
        movie_duration_ms,
        video_track.as_ref(),
        video_cfg.as_ref(),
        audio_track.as_ref(),
        audio_cfg.as_ref(),
        0,
        false,
    );
    let mdat_hdr_size: u64 = if mdat_payload_len + 8 <= u32::MAX as u64 {
        8
    } else {
        16
    };
    let probe_mdat_start = ftyp.len() as u64 + probe_moov.len() as u64 + mdat_hdr_size;
    let max_offset = [
        video_track
            .as_ref()
            .and_then(|t| t.chunk_offsets.last().copied())
            .unwrap_or(0),
        audio_track
            .as_ref()
            .and_then(|t| t.chunk_offsets.last().copied())
            .unwrap_or(0),
    ]
    .into_iter()
    .max()
    .unwrap_or(0);

    let use_co64 = probe_mdat_start + max_offset > u32::MAX as u64;
    let sized_moov = if use_co64 {
        build_moov(
            movie_duration_ms,
            video_track.as_ref(),
            video_cfg.as_ref(),
            audio_track.as_ref(),
            audio_cfg.as_ref(),
            0,
            true,
        )
    } else {
        probe_moov
    };

    let mdat_data_start = ftyp.len() as u64 + sized_moov.len() as u64 + mdat_hdr_size;
    let final_moov = build_moov(
        movie_duration_ms,
        video_track.as_ref(),
        video_cfg.as_ref(),
        audio_track.as_ref(),
        audio_cfg.as_ref(),
        mdat_data_start,
        use_co64,
    );
    debug_assert_eq!(final_moov.len(), sized_moov.len());

    // Pass 2: stream `+faststart` MP4 (`ftyp` + `moov` + `mdat`).
    let out_file = File::create(mp4_path)
        .map_err(|e| format!("Failed creating output MP4 {:?}: {}", mp4_path, e))?;
    let mut out = BufWriter::with_capacity(IO_BUF_CAPACITY, out_file);
    out.write_all(&ftyp)
        .map_err(|e| format!("Failed writing ftyp: {}", e))?;
    out.write_all(&final_moov)
        .map_err(|e| format!("Failed writing moov: {}", e))?;

    if mdat_hdr_size == 8 {
        let total = (mdat_payload_len + 8) as u32;
        out.write_all(&total.to_be_bytes())
            .map_err(|e| format!("Failed writing mdat size: {}", e))?;
        out.write_all(b"mdat")
            .map_err(|e| format!("Failed writing mdat header: {}", e))?;
    } else {
        out.write_all(&1u32.to_be_bytes())
            .map_err(|e| format!("Failed writing mdat size64 marker: {}", e))?;
        out.write_all(b"mdat")
            .map_err(|e| format!("Failed writing mdat header: {}", e))?;
        let total = mdat_payload_len + 16;
        out.write_all(&total.to_be_bytes())
            .map_err(|e| format!("Failed writing mdat largesize: {}", e))?;
    }

    let mut mdat_in = BufReader::with_capacity(
        IO_BUF_CAPACITY,
        File::open(mdat_tmp_path).map_err(|e| format!("Failed reopening temp mdat: {}", e))?,
    );
    let mut copy_buf = vec![0u8; IO_BUF_CAPACITY];
    loop {
        if stop_signal.load(Ordering::Relaxed) {
            return Err("Cancelled by user".to_string());
        }
        let n = mdat_in
            .read(&mut copy_buf)
            .map_err(|e| format!("Failed reading temp mdat: {}", e))?;
        if n == 0 {
            break;
        }
        out.write_all(&copy_buf[..n])
            .map_err(|e| format!("Failed writing MP4 mdat: {}", e))?;
    }

    out.flush()
        .map_err(|e| format!("Failed flushing MP4 {:?}: {}", mp4_path, e))?;
    Ok(())
}

fn seek_to_first_sync<R: Read>(
    reader: &mut BufReader<R>,
    pkt: &mut [u8; TS_PACKET_SIZE],
) -> Result<bool, String> {
    let mut byte = [0u8; 1];
    loop {
        match reader.read(&mut byte) {
            Ok(0) => return Ok(false),
            Ok(_) => {
                if byte[0] == TS_SYNC_BYTE {
                    pkt[0] = TS_SYNC_BYTE;
                    return read_exact_or_eof(reader, &mut pkt[1..]);
                }
            }
            Err(e) => return Err(format!("TS read error: {}", e)),
        }
    }
}

fn read_next_ts_packet<R: Read>(
    reader: &mut BufReader<R>,
    pkt: &mut [u8; TS_PACKET_SIZE],
) -> Result<bool, String> {
    if !read_exact_or_eof(reader, pkt)? {
        return Ok(false);
    }
    if pkt[0] == TS_SYNC_BYTE {
        return Ok(true);
    }
    // Re-sync if there is trailing/inserted padding between segments.
    for idx in 1..TS_PACKET_SIZE {
        if pkt[idx] == TS_SYNC_BYTE {
            let rem = TS_PACKET_SIZE - idx;
            pkt.copy_within(idx.., 0);
            return read_exact_or_eof(reader, &mut pkt[rem..]);
        }
    }
    seek_to_first_sync(reader, pkt)
}

fn read_exact_or_eof<R: Read>(reader: &mut R, mut dst: &mut [u8]) -> Result<bool, String> {
    while !dst.is_empty() {
        match reader.read(dst) {
            Ok(0) => return Ok(false),
            Ok(n) => dst = &mut dst[n..],
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("TS read error: {}", e)),
        }
    }
    Ok(true)
}

struct TsDemuxer<'a, W: Write> {
    mdat_writer: &'a mut W,
    mdat_pos: u64,
    pmt_pid: Option<u16>,
    video_pid: Option<u16>,
    audio_pid: Option<u16>,
    video_pes: PidBuffer,
    audio_pes: PidBuffer,
    video_pes_scratch: Vec<u8>,
    audio_pes_scratch: Vec<u8>,
    audio_carry: Vec<u8>,
    video_ts_norm: TimestampNormalizer,
    audio_ts_norm: TimestampNormalizer,
    audio_sample_cursor: Option<u64>,
    first_audio_pts_90k: Option<u64>,
    video_samples: Vec<SampleMeta>,
    audio_samples: Vec<SampleMeta>,
    sps_list: Vec<Vec<u8>>,
    pps_list: Vec<Vec<u8>>,
    video_dims: Option<SpsInfo>,
    audio_cfg: Option<AudioConfig>,
}

impl<'a, W: Write> TsDemuxer<'a, W> {
    fn new(mdat_writer: &'a mut W) -> Self {
        Self {
            mdat_writer,
            mdat_pos: 0,
            pmt_pid: None,
            video_pid: None,
            audio_pid: None,
            video_pes: PidBuffer {
                active: false,
                buf: Vec::with_capacity(64 * 1024),
            },
            audio_pes: PidBuffer {
                active: false,
                buf: Vec::with_capacity(8 * 1024),
            },
            video_pes_scratch: Vec::with_capacity(64 * 1024),
            audio_pes_scratch: Vec::with_capacity(8 * 1024),
            audio_carry: Vec::with_capacity(4 * 1024),
            video_ts_norm: TimestampNormalizer::new(3750), // ~24 fps fallback step in 90 kHz ticks
            audio_ts_norm: TimestampNormalizer::new(1920), // ~21.3 ms at 48 kHz in 90 kHz ticks
            audio_sample_cursor: None,
            first_audio_pts_90k: None,
            video_samples: Vec::with_capacity(16_384),
            audio_samples: Vec::with_capacity(32_768),
            sps_list: Vec::new(),
            pps_list: Vec::new(),
            video_dims: None,
            audio_cfg: None,
        }
    }

    fn process_packet(&mut self, pkt: &[u8; TS_PACKET_SIZE]) -> Result<(), String> {
        if (pkt[1] & 0x80) != 0 {
            return Ok(());
        }
        let pusi = (pkt[1] & 0x40) != 0;
        let pid = (((pkt[1] as u16) & 0x1F) << 8) | (pkt[2] as u16);
        let afc = (pkt[3] >> 4) & 0x03;

        if afc == 0 || afc == 2 {
            return Ok(());
        }

        let mut offset = 4usize;
        if afc == 3 {
            let af_len = pkt[4] as usize;
            offset = 5 + af_len;
            if offset >= TS_PACKET_SIZE {
                return Ok(());
            }
        }
        let payload = &pkt[offset..];

        if pid == 0x0000 {
            if pusi && !payload.is_empty() {
                let ptr = payload[0] as usize;
                if 1 + ptr < payload.len() {
                    self.parse_pat(&payload[1 + ptr..]);
                }
            }
            return Ok(());
        }

        if Some(pid) == self.pmt_pid {
            if pusi && !payload.is_empty() {
                let ptr = payload[0] as usize;
                if 1 + ptr < payload.len() {
                    self.parse_pmt(&payload[1 + ptr..])?;
                }
            }
            return Ok(());
        }

        if Some(pid) == self.video_pid {
            if pusi {
                if self.video_pes.active && !self.video_pes.buf.is_empty() {
                    let mut completed = std::mem::take(&mut self.video_pes.buf);
                    self.video_pes.buf = std::mem::take(&mut self.video_pes_scratch);
                    self.video_pes.buf.clear();
                    let res = self.flush_video_pes(&completed);
                    completed.clear();
                    self.video_pes_scratch = completed;
                    res?;
                }
                self.video_pes.active = true;
            }
            if self.video_pes.active {
                self.video_pes.buf.extend_from_slice(payload);
            }
        } else if Some(pid) == self.audio_pid {
            if pusi {
                if self.audio_pes.active && !self.audio_pes.buf.is_empty() {
                    let mut completed = std::mem::take(&mut self.audio_pes.buf);
                    self.audio_pes.buf = std::mem::take(&mut self.audio_pes_scratch);
                    self.audio_pes.buf.clear();
                    let res = self.flush_audio_pes(&completed);
                    completed.clear();
                    self.audio_pes_scratch = completed;
                    res?;
                }
                self.audio_pes.active = true;
            }
            if self.audio_pes.active {
                self.audio_pes.buf.extend_from_slice(payload);
            }
        }

        Ok(())
    }

    fn flush(&mut self) -> Result<(), String> {
        if self.video_pes.active && !self.video_pes.buf.is_empty() {
            let completed = std::mem::take(&mut self.video_pes.buf);
            self.flush_video_pes(&completed)?;
            self.video_pes.active = false;
        }
        if self.audio_pes.active && !self.audio_pes.buf.is_empty() {
            let completed = std::mem::take(&mut self.audio_pes.buf);
            self.flush_audio_pes(&completed)?;
            self.audio_pes.active = false;
        }
        if !self.audio_carry.is_empty() {
            let carry = std::mem::take(&mut self.audio_carry);
            self.consume_adts_frames(&carry)?;
        }
        Ok(())
    }

    fn parse_pat(&mut self, section: &[u8]) {
        if section.len() < 8 || section[0] != 0x00 {
            return;
        }
        let section_len = (((section[1] as usize) & 0x0F) << 8) | (section[2] as usize);
        let end = (3 + section_len).min(section.len());
        if end < 12 {
            return;
        }
        // Section header is 8 bytes; trailing 4 bytes are CRC32.
        let mut pos = 8;
        while pos + 4 <= end - 4 {
            let prog_num = u16::from_be_bytes([section[pos], section[pos + 1]]);
            let pid = (((section[pos + 2] as u16) & 0x1F) << 8) | (section[pos + 3] as u16);
            if prog_num != 0 {
                self.pmt_pid = Some(pid);
                return;
            }
            pos += 4;
        }
    }

    fn parse_pmt(&mut self, section: &[u8]) -> Result<(), String> {
        if section.len() < 12 || section[0] != 0x02 {
            return Ok(());
        }
        let section_len = (((section[1] as usize) & 0x0F) << 8) | (section[2] as usize);
        let end = (3 + section_len).min(section.len());
        if end < 16 {
            return Ok(());
        }
        let prog_info_len = (((section[10] as usize) & 0x0F) << 8) | (section[11] as usize);
        let mut pos = 12 + prog_info_len;
        while pos + 5 <= end - 4 {
            let stream_type = section[pos];
            let es_pid = (((section[pos + 1] as u16) & 0x1F) << 8) | (section[pos + 2] as u16);
            let es_info_len =
                (((section[pos + 3] as usize) & 0x0F) << 8) | (section[pos + 4] as usize);

            match stream_type {
                STREAM_TYPE_H264 if self.video_pid.is_none() => {
                    self.video_pid = Some(es_pid);
                }
                STREAM_TYPE_AAC_ADTS if self.audio_pid.is_none() => {
                    self.audio_pid = Some(es_pid);
                }
                0x24 => {
                    return Err(
                        "Unsupported video codec (HEVC/H.265) for native muxer; falling back"
                            .to_string(),
                    );
                }
                _ => {}
            }
            pos += 5 + es_info_len;
        }
        Ok(())
    }

    fn flush_video_pes(&mut self, pes: &[u8]) -> Result<(), String> {
        let Some((pts_raw, dts_raw, payload)) = parse_pes(pes) else {
            return Ok(());
        };
        let dts_raw = dts_raw.or(pts_raw).unwrap_or(0);
        let pts_raw = pts_raw.unwrap_or(dts_raw);

        let dts = self.video_ts_norm.normalize(dts_raw);
        let raw_delta = pts_raw as i64 - dts_raw as i64;
        // Handle 33-bit wrap across PTS/DTS difference if needed.
        let cts_offset = if raw_delta.abs() > (PTS_WRAP_MODULO / 2) as i64 {
            if raw_delta < 0 {
                raw_delta + PTS_WRAP_MODULO as i64
            } else {
                raw_delta - PTS_WRAP_MODULO as i64
            }
        } else {
            raw_delta
        };

        let sample_start = self.mdat_pos;
        let mut sample_size: u32 = 0;
        let mut is_sync = false;

        for_each_annex_b_nalu(payload, |nalu| -> Result<(), String> {
            if nalu.is_empty() {
                return Ok(());
            }
            let nalu_type = nalu[0] & 0x1F;
            match nalu_type {
                7 => {
                    if !self.sps_list.iter().any(|s| s.as_slice() == nalu) {
                        if self.video_dims.is_none() {
                            self.video_dims = parse_h264_sps(nalu);
                        }
                        self.sps_list.push(nalu.to_vec());
                    }
                }
                8 => {
                    if !self.pps_list.iter().any(|p| p.as_slice() == nalu) {
                        self.pps_list.push(nalu.to_vec());
                    }
                }
                9 => {
                    // Access Unit Delimiter (AUD) is omitted in MP4 AVCC samples.
                }
                _ => {
                    if nalu_type == 5 {
                        is_sync = true;
                    }
                    let len_be = (nalu.len() as u32).to_be_bytes();
                    self.mdat_writer
                        .write_all(&len_be)
                        .map_err(|e| format!("Failed writing NALU length: {}", e))?;
                    self.mdat_writer
                        .write_all(nalu)
                        .map_err(|e| format!("Failed writing NALU payload: {}", e))?;
                    let added = 4u64 + nalu.len() as u64;
                    self.mdat_pos += added;
                    sample_size = sample_size.saturating_add(added as u32);
                }
            }
            Ok(())
        })?;

        if sample_size > 0 {
            self.video_samples.push(SampleMeta {
                offset: sample_start,
                size: sample_size,
                dts,
                cts_offset,
                is_sync,
            });
        }
        Ok(())
    }

    fn flush_audio_pes(&mut self, pes: &[u8]) -> Result<(), String> {
        let Some((pts_raw, _dts_raw, payload)) = parse_pes(pes) else {
            return Ok(());
        };
        if let Some(raw_pts) = pts_raw {
            let norm_pts = self.audio_ts_norm.normalize(raw_pts);
            if self.first_audio_pts_90k.is_none() {
                self.first_audio_pts_90k = Some(norm_pts);
            }
        }

        if self.audio_carry.is_empty() {
            self.consume_adts_frames(payload)?;
        } else {
            let mut combined = std::mem::take(&mut self.audio_carry);
            combined.extend_from_slice(payload);
            self.consume_adts_frames(&combined)?;
        }
        Ok(())
    }

    fn consume_adts_frames(&mut self, data: &[u8]) -> Result<(), String> {
        let mut pos = 0usize;
        while pos + 7 <= data.len() {
            if data[pos] != 0xFF || (data[pos + 1] & 0xF0) != 0xF0 {
                pos += 1;
                continue;
            }
            let hdr = &data[pos..];
            let protection_absent = (hdr[1] & 0x01) != 0;
            let hdr_len = if protection_absent { 7 } else { 9 };
            let frame_len = (((hdr[3] as usize) & 0x03) << 11)
                | ((hdr[4] as usize) << 3)
                | (((hdr[5] as usize) >> 5) & 0x07);

            if frame_len < hdr_len {
                pos += 2;
                continue;
            }
            if pos + frame_len > data.len() {
                // Incomplete trailing ADTS frame: buffer for the next PES packet.
                self.audio_carry.extend_from_slice(&data[pos..]);
                return Ok(());
            }

            let profile_minus_1 = (hdr[2] >> 6) & 0x03;
            let audio_object_type = profile_minus_1 + 1;
            let freq_idx = (hdr[2] >> 2) & 0x0F;
            let channel_cfg = ((hdr[2] & 0x01) << 2) | ((hdr[3] >> 6) & 0x03);
            let sample_rate = AAC_SAMPLE_RATES
                .get(freq_idx as usize)
                .copied()
                .ok_or_else(|| format!("Unsupported AAC sample rate index: {}", freq_idx))?;

            if self.audio_cfg.is_none() {
                let asc_val: u16 = (((audio_object_type as u16) & 0x1F) << 11)
                    | (((freq_idx as u16) & 0x0F) << 7)
                    | (((channel_cfg as u16) & 0x0F) << 3);
                self.audio_cfg = Some(AudioConfig {
                    sample_rate,
                    channels: channel_cfg.max(1),
                    audio_specific_config: asc_val.to_be_bytes(),
                });
            }

            if self.audio_sample_cursor.is_none() {
                let start_90k = self.first_audio_pts_90k.unwrap_or(0);
                let start_ticks = (start_90k as u128 * sample_rate as u128 / 90_000u128) as u64;
                self.audio_sample_cursor = Some(start_ticks);
            }

            let raw_aac = &data[pos + hdr_len..pos + frame_len];
            let sample_offset = self.mdat_pos;
            self.mdat_writer
                .write_all(raw_aac)
                .map_err(|e| format!("Failed writing AAC frame: {}", e))?;
            self.mdat_pos += raw_aac.len() as u64;

            let dts = self.audio_sample_cursor.unwrap_or(0);
            self.audio_sample_cursor = Some(dts + 1024);

            self.audio_samples.push(SampleMeta {
                offset: sample_offset,
                size: raw_aac.len() as u32,
                dts,
                cts_offset: 0,
                is_sync: true,
            });

            pos += frame_len;
        }

        if pos < data.len() {
            self.audio_carry.extend_from_slice(&data[pos..]);
        }
        Ok(())
    }

    fn build_video_config(&self) -> Option<VideoConfig> {
        if self.sps_list.is_empty() || self.pps_list.is_empty() {
            return None;
        }
        let info = self.video_dims.unwrap_or(SpsInfo {
            width: 1920,
            height: 1080,
            profile_idc: 100,
            chroma_format_idc: 1,
            bit_depth_luma_minus8: 0,
            bit_depth_chroma_minus8: 0,
        });
        Some(VideoConfig {
            width: info.width,
            height: info.height,
            sps: self.sps_list.clone(),
            pps: self.pps_list.clone(),
            profile_idc: info.profile_idc,
            chroma_format_idc: info.chroma_format_idc,
            bit_depth_luma_minus8: info.bit_depth_luma_minus8,
            bit_depth_chroma_minus8: info.bit_depth_chroma_minus8,
        })
    }
}

fn parse_pes(pes: &[u8]) -> Option<(Option<u64>, Option<u64>, &[u8])> {
    if pes.len() < 9 || pes[0] != 0x00 || pes[1] != 0x00 || pes[2] != 0x01 {
        return None;
    }
    let pts_dts_flags = (pes[7] >> 6) & 0x03;
    let header_data_len = pes[8] as usize;
    let payload_start = 9 + header_data_len;
    if payload_start > pes.len() {
        return None;
    }

    let pts = if pts_dts_flags >= 2 && pes.len() >= 14 {
        Some(decode_pes_timestamp(&pes[9..14]))
    } else {
        None
    };
    let dts = if pts_dts_flags == 3 && pes.len() >= 19 {
        Some(decode_pes_timestamp(&pes[14..19]))
    } else {
        None
    };

    Some((pts, dts, &pes[payload_start..]))
}

fn decode_pes_timestamp(b: &[u8]) -> u64 {
    let p32_30 = ((b[0] as u64) >> 1) & 0x07;
    let p29_22 = b[1] as u64;
    let p21_15 = ((b[2] as u64) >> 1) & 0x7F;
    let p14_7 = b[3] as u64;
    let p6_0 = ((b[4] as u64) >> 1) & 0x7F;
    (p32_30 << 30) | (p29_22 << 22) | (p21_15 << 15) | (p14_7 << 7) | p6_0
}

fn for_each_annex_b_nalu<'a, E, F>(data: &'a [u8], mut f: F) -> Result<(), E>
where
    F: FnMut(&'a [u8]) -> Result<(), E>,
{
    let len = data.len();
    let mut i = 0usize;
    let mut cur_start: Option<usize> = None;

    while i + 2 < len {
        // Fast skip non-zero bytes (majority of H.264 slice payloads).
        if data[i] != 0 {
            i += 1;
            continue;
        }
        let sc_len = if i + 3 < len && data[i + 1] == 0 && data[i + 2] == 0 && data[i + 3] == 1 {
            4
        } else if data[i + 1] == 0 && data[i + 2] == 1 {
            3
        } else {
            0
        };

        if sc_len > 0 {
            if let Some(start) = cur_start {
                if start < i {
                    f(&data[start..i])?;
                }
            }
            cur_start = Some(i + sc_len);
            i += sc_len;
        } else {
            i += 1;
        }
    }

    if let Some(start) = cur_start {
        if start < len {
            f(&data[start..])?;
        }
    }
    Ok(())
}

#[cfg(test)]
fn split_annex_b(data: &[u8]) -> Vec<&[u8]> {
    let mut nalus = Vec::new();
    let _ = for_each_annex_b_nalu(data, |n| -> Result<(), ()> {
        nalus.push(n);
        Ok(())
    });
    nalus
}

struct BitReader<'a> {
    data: &'a [u8],
    bit_pos: usize,
}

impl<'a> BitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, bit_pos: 0 }
    }

    fn read_bit(&mut self) -> Option<u32> {
        let byte_idx = self.bit_pos / 8;
        if byte_idx >= self.data.len() {
            return None;
        }
        let bit_idx = 7 - (self.bit_pos % 8);
        self.bit_pos += 1;
        Some(((self.data[byte_idx] >> bit_idx) & 1) as u32)
    }

    fn read_bits(&mut self, n: usize) -> Option<u32> {
        let mut val = 0u32;
        for _ in 0..n {
            val = (val << 1) | self.read_bit()?;
        }
        Some(val)
    }

    fn read_ue(&mut self) -> Option<u32> {
        let mut zeros = 0usize;
        while self.read_bit()? == 0 {
            zeros += 1;
            if zeros > 31 {
                return None;
            }
        }
        let suffix = self.read_bits(zeros)?;
        Some((1u32 << zeros) - 1 + suffix)
    }

    fn read_se(&mut self) -> Option<i32> {
        let code = self.read_ue()?;
        let val = ((code + 1) >> 1) as i32;
        if (code & 1) == 0 {
            Some(-val)
        } else {
            Some(val)
        }
    }
}

fn strip_emulation_prevention(rbsp_nalu: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(rbsp_nalu.len());
    let mut i = 0usize;
    while i < rbsp_nalu.len() {
        if i + 2 < rbsp_nalu.len()
            && rbsp_nalu[i] == 0x00
            && rbsp_nalu[i + 1] == 0x00
            && rbsp_nalu[i + 2] == 0x03
        {
            out.push(0x00);
            out.push(0x00);
            i += 3;
        } else {
            out.push(rbsp_nalu[i]);
            i += 1;
        }
    }
    out
}

#[derive(Clone, Copy, Debug)]
struct SpsInfo {
    width: u16,
    height: u16,
    profile_idc: u8,
    chroma_format_idc: u8,
    bit_depth_luma_minus8: u8,
    bit_depth_chroma_minus8: u8,
}

/// Parses an H.264 SPS NALU into display dimensions and profile parameters.
fn parse_h264_sps(nalu: &[u8]) -> Option<SpsInfo> {
    if nalu.len() < 4 {
        return None;
    }
    let rbsp = strip_emulation_prevention(&nalu[1..]);
    let mut br = BitReader::new(&rbsp);

    let profile_idc = br.read_bits(8)? as u8;
    let _constraint_flags = br.read_bits(8)?;
    let _level_idc = br.read_bits(8)?;
    let _seq_param_set_id = br.read_ue()?;

    let mut chroma_format_idc = 1u8;
    let mut bit_depth_luma_minus8 = 0u8;
    let mut bit_depth_chroma_minus8 = 0u8;

    if matches!(
        profile_idc,
        100 | 110 | 122 | 244 | 44 | 83 | 86 | 118 | 128 | 138 | 139 | 134 | 135
    ) {
        chroma_format_idc = br.read_ue()? as u8;
        if chroma_format_idc == 3 {
            let _separate_colour_plane_flag = br.read_bit()?;
        }
        bit_depth_luma_minus8 = br.read_ue()? as u8;
        bit_depth_chroma_minus8 = br.read_ue()? as u8;
        let _qpprime_y_zero_transform_bypass_flag = br.read_bit()?;
        let seq_scaling_matrix_present_flag = br.read_bit()?;
        if seq_scaling_matrix_present_flag == 1 {
            let count = if chroma_format_idc != 3 { 8 } else { 12 };
            for i in 0..count {
                if br.read_bit()? == 1 {
                    let size = if i < 6 { 16 } else { 64 };
                    let mut last_scale = 8i32;
                    let mut next_scale = 8i32;
                    for _ in 0..size {
                        if next_scale != 0 {
                            let delta = br.read_se()?;
                            next_scale = (last_scale + delta + 256) % 256;
                        }
                        last_scale = if next_scale == 0 {
                            last_scale
                        } else {
                            next_scale
                        };
                    }
                }
            }
        }
    }

    let _log2_max_frame_num_minus4 = br.read_ue()?;
    let pic_order_cnt_type = br.read_ue()?;
    if pic_order_cnt_type == 0 {
        let _log2_max_pic_order_cnt_lsb_minus4 = br.read_ue()?;
    } else if pic_order_cnt_type == 1 {
        let _delta_pic_order_always_zero_flag = br.read_bit()?;
        let _offset_for_non_ref_pic = br.read_se()?;
        let _offset_for_top_to_bottom_field = br.read_se()?;
        let num_ref_frames_in_pic_order_cnt_cycle = br.read_ue()?;
        for _ in 0..num_ref_frames_in_pic_order_cnt_cycle {
            let _ = br.read_se()?;
        }
    }

    let _max_num_ref_frames = br.read_ue()?;
    let _gaps_in_frame_num_value_allowed_flag = br.read_bit()?;
    let pic_width_in_mbs_minus1 = br.read_ue()?;
    let pic_height_in_map_units_minus1 = br.read_ue()?;
    let frame_mbs_only_flag = br.read_bit()?;
    if frame_mbs_only_flag == 0 {
        let _mb_adaptive_frame_field_flag = br.read_bit()?;
    }
    let _direct_8x8_inference_flag = br.read_bit()?;
    let frame_cropping_flag = br.read_bit()?;

    let (crop_left, crop_right, crop_top, crop_bottom) = if frame_cropping_flag == 1 {
        (br.read_ue()?, br.read_ue()?, br.read_ue()?, br.read_ue()?)
    } else {
        (0, 0, 0, 0)
    };

    let sub_width_c = match chroma_format_idc {
        1 | 2 => 2,
        _ => 1,
    };
    let sub_height_c = if chroma_format_idc == 1 { 2 } else { 1 };
    let crop_unit_x = sub_width_c;
    let crop_unit_y = sub_height_c * (2 - frame_mbs_only_flag);

    let width =
        ((pic_width_in_mbs_minus1 + 1) * 16).saturating_sub((crop_left + crop_right) * crop_unit_x);
    let height = ((2 - frame_mbs_only_flag) * (pic_height_in_map_units_minus1 + 1) * 16)
        .saturating_sub((crop_top + crop_bottom) * crop_unit_y);

    Some(SpsInfo {
        width: width.clamp(1, u16::MAX as u32) as u16,
        height: height.clamp(1, u16::MAX as u32) as u16,
        profile_idc,
        chroma_format_idc,
        bit_depth_luma_minus8,
        bit_depth_chroma_minus8,
    })
}

fn build_tracks(
    mut video_samples: Vec<SampleMeta>,
    mut audio_samples: Vec<SampleMeta>,
    audio_cfg: &Option<AudioConfig>,
) -> Result<(Option<TrackBuild>, Option<TrackBuild>), String> {
    let first_video_dts_90k = video_samples.first().map(|s| s.dts);
    let first_audio_dts_90k = audio_samples
        .first()
        .zip(audio_cfg.as_ref())
        .map(|(s, cfg)| (s.dts as u128 * VIDEO_TIMESCALE as u128 / cfg.sample_rate as u128) as u64);

    let base_90k = match (first_video_dts_90k, first_audio_dts_90k) {
        (Some(v), Some(a)) => v.min(a),
        (Some(v), None) => v,
        (None, Some(a)) => a,
        (None, None) => 0,
    };

    let mut next_track_id = 1u32;

    let video_track = if !video_samples.is_empty() {
        let tid = next_track_id;
        next_track_id += 1;

        let start_delay_ms = first_video_dts_90k
            .map(|v| ticks_to_ms(v.saturating_sub(base_90k), VIDEO_TIMESCALE))
            .unwrap_or(0);
        let first_dts = video_samples[0].dts;
        for s in &mut video_samples {
            s.dts = s.dts.saturating_sub(first_dts);
        }

        let duration_ticks = compute_track_duration(&video_samples, 3750);
        let (chunk_offsets, chunk_runs) = build_chunks(&video_samples);
        let (avg_br, max_br) = compute_bitrates(&video_samples, duration_ticks, VIDEO_TIMESCALE);

        Some(TrackBuild {
            track_id: tid,
            timescale: VIDEO_TIMESCALE,
            duration_ticks,
            start_delay_ms,
            samples: video_samples,
            chunk_offsets,
            chunk_runs,
            avg_bitrate: avg_br,
            max_bitrate: max_br,
        })
    } else {
        None
    };

    let audio_track = if let (false, Some(cfg)) = (audio_samples.is_empty(), audio_cfg.as_ref()) {
        let tid = next_track_id;
        let start_delay_ms = first_audio_dts_90k
            .map(|a| ticks_to_ms(a.saturating_sub(base_90k), VIDEO_TIMESCALE))
            .unwrap_or(0);
        let first_dts = audio_samples[0].dts;
        for s in &mut audio_samples {
            s.dts = s.dts.saturating_sub(first_dts);
        }

        let duration_ticks = compute_track_duration(&audio_samples, 1024);
        let (chunk_offsets, chunk_runs) = build_chunks(&audio_samples);
        let (avg_br, max_br) = compute_bitrates(&audio_samples, duration_ticks, cfg.sample_rate);

        Some(TrackBuild {
            track_id: tid,
            timescale: cfg.sample_rate,
            duration_ticks,
            start_delay_ms,
            samples: audio_samples,
            chunk_offsets,
            chunk_runs,
            avg_bitrate: avg_br,
            max_bitrate: max_br,
        })
    } else {
        None
    };

    Ok((video_track, audio_track))
}

fn compute_track_duration(samples: &[SampleMeta], default_delta: u64) -> u64 {
    if samples.is_empty() {
        return 0;
    }
    if samples.len() == 1 {
        return default_delta;
    }
    let last_delta = samples[samples.len() - 1]
        .dts
        .saturating_sub(samples[samples.len() - 2].dts);
    let tail = if last_delta > 0 {
        last_delta
    } else {
        let non_zero: Vec<u64> = samples
            .windows(2)
            .map(|w| w[1].dts.saturating_sub(w[0].dts))
            .filter(|&d| d > 0)
            .collect();
        if non_zero.is_empty() {
            default_delta
        } else {
            non_zero.iter().sum::<u64>() / non_zero.len() as u64
        }
    };
    samples.last().unwrap().dts + tail
}

fn build_chunks(samples: &[SampleMeta]) -> (Vec<u64>, Vec<ChunkRun>) {
    let mut chunk_offsets = Vec::new();
    let mut chunk_counts = Vec::new();

    let mut cur_end = u64::MAX;
    for s in samples {
        if s.offset == cur_end && !chunk_counts.is_empty() {
            *chunk_counts.last_mut().unwrap() += 1;
            cur_end = s.offset + s.size as u64;
        } else {
            chunk_offsets.push(s.offset);
            chunk_counts.push(1u32);
            cur_end = s.offset + s.size as u64;
        }
    }

    let mut runs = Vec::new();
    let mut prev_spc = 0u32;
    for (idx, &spc) in chunk_counts.iter().enumerate() {
        if spc != prev_spc {
            runs.push(ChunkRun {
                first_chunk: (idx + 1) as u32,
                samples_per_chunk: spc,
            });
            prev_spc = spc;
        }
    }
    (chunk_offsets, runs)
}

fn compute_bitrates(samples: &[SampleMeta], duration_ticks: u64, timescale: u32) -> (u32, u32) {
    if duration_ticks == 0 || timescale == 0 {
        return (128_000, 192_000);
    }
    let total_bytes: u128 = samples.iter().map(|s| s.size as u128).sum();
    let bits_per_sec = (total_bytes * 8 * timescale as u128) / duration_ticks as u128;
    let avg = bits_per_sec.clamp(1_000, u32::MAX as u128) as u32;
    (avg, avg.saturating_mul(2))
}

fn ticks_to_ms(ticks: u64, timescale: u32) -> u64 {
    if timescale == 0 {
        return 0;
    }
    ((ticks as u128 * MOVIE_TIMESCALE as u128) / timescale as u128) as u64
}

fn write_box(out: &mut Vec<u8>, tag: &[u8; 4], payload: &[u8]) {
    let size = (8 + payload.len()) as u32;
    out.extend_from_slice(&size.to_be_bytes());
    out.extend_from_slice(tag);
    out.extend_from_slice(payload);
}

fn write_full_box(out: &mut Vec<u8>, tag: &[u8; 4], version: u8, flags: u32, payload: &[u8]) {
    let size = (12 + payload.len()) as u32;
    out.extend_from_slice(&size.to_be_bytes());
    out.extend_from_slice(tag);
    out.push(version);
    out.extend_from_slice(&flags.to_be_bytes()[1..4]);
    out.extend_from_slice(payload);
}

fn build_ftyp() -> Vec<u8> {
    let mut p = Vec::with_capacity(24);
    p.extend_from_slice(b"isom");
    p.extend_from_slice(&0x0000_0200u32.to_be_bytes());
    p.extend_from_slice(b"isom");
    p.extend_from_slice(b"iso2");
    p.extend_from_slice(b"avc1");
    p.extend_from_slice(b"mp41");
    let mut box_buf = Vec::with_capacity(8 + p.len());
    write_box(&mut box_buf, b"ftyp", &p);
    box_buf
}

fn build_moov(
    movie_duration_ms: u64,
    video_track: Option<&TrackBuild>,
    video_cfg: Option<&VideoConfig>,
    audio_track: Option<&TrackBuild>,
    audio_cfg: Option<&AudioConfig>,
    mdat_data_start: u64,
    use_co64: bool,
) -> Vec<u8> {
    let mut p = Vec::new();
    let next_track_id = (video_track.is_some() as u32) + (audio_track.is_some() as u32) + 1;
    p.extend_from_slice(&build_mvhd(movie_duration_ms, next_track_id));

    if let (Some(track), Some(cfg)) = (video_track, video_cfg) {
        p.extend_from_slice(&build_trak_video(track, cfg, mdat_data_start, use_co64));
    }
    if let (Some(track), Some(cfg)) = (audio_track, audio_cfg) {
        p.extend_from_slice(&build_trak_audio(track, cfg, mdat_data_start, use_co64));
    }

    let mut out = Vec::with_capacity(8 + p.len());
    write_box(&mut out, b"moov", &p);
    out
}

fn write_identity_matrix(out: &mut Vec<u8>) {
    for val in [0x0001_0000u32, 0, 0, 0, 0x0001_0000, 0, 0, 0, 0x4000_0000] {
        out.extend_from_slice(&val.to_be_bytes());
    }
}

fn build_mvhd(duration_ms: u64, next_track_id: u32) -> Vec<u8> {
    let v1 = duration_ms > u32::MAX as u64;
    let mut p = Vec::new();
    if v1 {
        p.extend_from_slice(&0u64.to_be_bytes()); // creation_time
        p.extend_from_slice(&0u64.to_be_bytes()); // modification_time
        p.extend_from_slice(&MOVIE_TIMESCALE.to_be_bytes());
        p.extend_from_slice(&duration_ms.to_be_bytes());
    } else {
        p.extend_from_slice(&0u32.to_be_bytes());
        p.extend_from_slice(&0u32.to_be_bytes());
        p.extend_from_slice(&MOVIE_TIMESCALE.to_be_bytes());
        p.extend_from_slice(&(duration_ms as u32).to_be_bytes());
    }
    p.extend_from_slice(&0x0001_0000u32.to_be_bytes()); // rate = 1.0
    p.extend_from_slice(&0x0100u16.to_be_bytes()); // volume = 1.0
    p.extend_from_slice(&0u16.to_be_bytes()); // reserved
    p.extend_from_slice(&[0u8; 8]); // reserved
    write_identity_matrix(&mut p);
    p.extend_from_slice(&[0u8; 24]); // pre_defined
    p.extend_from_slice(&next_track_id.to_be_bytes());

    let mut out = Vec::with_capacity(12 + p.len());
    write_full_box(&mut out, b"mvhd", if v1 { 1 } else { 0 }, 0, &p);
    out
}

fn build_tkhd(track: &TrackBuild, width: u16, height: u16, is_audio: bool) -> Vec<u8> {
    let duration_ms = ticks_to_ms(track.duration_ticks, track.timescale);
    let v1 = duration_ms > u32::MAX as u64;
    let mut p = Vec::new();
    if v1 {
        p.extend_from_slice(&0u64.to_be_bytes());
        p.extend_from_slice(&0u64.to_be_bytes());
        p.extend_from_slice(&track.track_id.to_be_bytes());
        p.extend_from_slice(&0u32.to_be_bytes());
        p.extend_from_slice(&duration_ms.to_be_bytes());
    } else {
        p.extend_from_slice(&0u32.to_be_bytes());
        p.extend_from_slice(&0u32.to_be_bytes());
        p.extend_from_slice(&track.track_id.to_be_bytes());
        p.extend_from_slice(&0u32.to_be_bytes());
        p.extend_from_slice(&(duration_ms as u32).to_be_bytes());
    }
    p.extend_from_slice(&[0u8; 8]); // reserved
    p.extend_from_slice(&0u16.to_be_bytes()); // layer
    p.extend_from_slice(&(if is_audio { 1u16 } else { 0u16 }).to_be_bytes()); // alternate_group
    p.extend_from_slice(&(if is_audio { 0x0100u16 } else { 0u16 }).to_be_bytes()); // volume
    p.extend_from_slice(&0u16.to_be_bytes()); // reserved
    write_identity_matrix(&mut p);
    p.extend_from_slice(&((width as u32) << 16).to_be_bytes());
    p.extend_from_slice(&((height as u32) << 16).to_be_bytes());

    let mut out = Vec::with_capacity(12 + p.len());
    // flags = 0x000003 (track_enabled | track_in_movie)
    write_full_box(&mut out, b"tkhd", if v1 { 1 } else { 0 }, 0x000003, &p);
    out
}

fn build_edts_if_needed(track: &TrackBuild) -> Vec<u8> {
    if track.start_delay_ms == 0 {
        return Vec::new();
    }
    let dur_ms = ticks_to_ms(track.duration_ticks, track.timescale);
    let mut elst_p = Vec::new();
    elst_p.extend_from_slice(&2u32.to_be_bytes()); // entry_count
                                                   // Entry 1: empty edit for start delay
    elst_p.extend_from_slice(&(track.start_delay_ms as u32).to_be_bytes());
    elst_p.extend_from_slice(&(-1i32).to_be_bytes());
    elst_p.extend_from_slice(&1u16.to_be_bytes());
    elst_p.extend_from_slice(&0u16.to_be_bytes());
    // Entry 2: media edit
    elst_p.extend_from_slice(&(dur_ms as u32).to_be_bytes());
    elst_p.extend_from_slice(&0i32.to_be_bytes());
    elst_p.extend_from_slice(&1u16.to_be_bytes());
    elst_p.extend_from_slice(&0u16.to_be_bytes());

    let mut elst = Vec::new();
    write_full_box(&mut elst, b"elst", 0, 0, &elst_p);
    let mut edts = Vec::new();
    write_box(&mut edts, b"edts", &elst);
    edts
}

fn build_mdhd(timescale: u32, duration_ticks: u64) -> Vec<u8> {
    let v1 = duration_ticks > u32::MAX as u64;
    let mut p = Vec::new();
    if v1 {
        p.extend_from_slice(&0u64.to_be_bytes());
        p.extend_from_slice(&0u64.to_be_bytes());
        p.extend_from_slice(&timescale.to_be_bytes());
        p.extend_from_slice(&duration_ticks.to_be_bytes());
    } else {
        p.extend_from_slice(&0u32.to_be_bytes());
        p.extend_from_slice(&0u32.to_be_bytes());
        p.extend_from_slice(&timescale.to_be_bytes());
        p.extend_from_slice(&(duration_ticks as u32).to_be_bytes());
    }
    p.extend_from_slice(&0x55C4u16.to_be_bytes()); // "und"
    p.extend_from_slice(&0u16.to_be_bytes());

    let mut out = Vec::with_capacity(12 + p.len());
    write_full_box(&mut out, b"mdhd", if v1 { 1 } else { 0 }, 0, &p);
    out
}

fn build_hdlr(handler_type: &[u8; 4], name: &[u8]) -> Vec<u8> {
    let mut p = Vec::with_capacity(20 + name.len());
    p.extend_from_slice(&0u32.to_be_bytes());
    p.extend_from_slice(handler_type);
    p.extend_from_slice(&[0u8; 12]);
    p.extend_from_slice(name);
    let mut out = Vec::with_capacity(12 + p.len());
    write_full_box(&mut out, b"hdlr", 0, 0, &p);
    out
}

fn build_dinf() -> Vec<u8> {
    let mut url = Vec::new();
    write_full_box(&mut url, b"url ", 0, 1, &[]);
    let mut dref_p = Vec::new();
    dref_p.extend_from_slice(&1u32.to_be_bytes());
    dref_p.extend_from_slice(&url);
    let mut dref = Vec::new();
    write_full_box(&mut dref, b"dref", 0, 0, &dref_p);
    let mut dinf = Vec::new();
    write_box(&mut dinf, b"dinf", &dref);
    dinf
}

fn build_avcc(cfg: &VideoConfig) -> Vec<u8> {
    let sps0 = &cfg.sps[0];
    let mut p = vec![
        1, // configurationVersion
        sps0.get(1).copied().unwrap_or(cfg.profile_idc),
        sps0.get(2).copied().unwrap_or(0),
        sps0.get(3).copied().unwrap_or(40),
        0xFF, // 4-byte lengthSizeMinusOne = 3
        0xE0 | (cfg.sps.len().min(31) as u8),
    ];
    for sps in cfg.sps.iter().take(31) {
        p.extend_from_slice(&(sps.len() as u16).to_be_bytes());
        p.extend_from_slice(sps);
    }
    p.push(cfg.pps.len().min(255) as u8);
    for pps in cfg.pps.iter().take(255) {
        p.extend_from_slice(&(pps.len() as u16).to_be_bytes());
        p.extend_from_slice(pps);
    }
    if matches!(cfg.profile_idc, 100 | 110 | 122 | 144) {
        p.push(0xFC | (cfg.chroma_format_idc & 0x03));
        p.push(0xF8 | (cfg.bit_depth_luma_minus8 & 0x07));
        p.push(0xF8 | (cfg.bit_depth_chroma_minus8 & 0x07));
        p.push(0); // numOfSequenceParameterSetExt
    }
    let mut out = Vec::with_capacity(8 + p.len());
    write_box(&mut out, b"avcC", &p);
    out
}

fn build_stsd_video(cfg: &VideoConfig) -> Vec<u8> {
    let mut avc1_p = Vec::new();
    avc1_p.extend_from_slice(&[0u8; 6]); // reserved
    avc1_p.extend_from_slice(&1u16.to_be_bytes()); // data_reference_index
    avc1_p.extend_from_slice(&[0u8; 16]); // pre_defined + reserved
    avc1_p.extend_from_slice(&cfg.width.to_be_bytes());
    avc1_p.extend_from_slice(&cfg.height.to_be_bytes());
    avc1_p.extend_from_slice(&0x0048_0000u32.to_be_bytes()); // 72 dpi
    avc1_p.extend_from_slice(&0x0048_0000u32.to_be_bytes()); // 72 dpi
    avc1_p.extend_from_slice(&0u32.to_be_bytes()); // reserved
    avc1_p.extend_from_slice(&1u16.to_be_bytes()); // frame_count
    avc1_p.extend_from_slice(&[0u8; 32]); // compressorname
    avc1_p.extend_from_slice(&0x0018u16.to_be_bytes()); // depth = 24
    avc1_p.extend_from_slice(&(-1i16).to_be_bytes()); // pre_defined = -1
    avc1_p.extend_from_slice(&build_avcc(cfg));

    let mut avc1 = Vec::new();
    write_box(&mut avc1, b"avc1", &avc1_p);

    let mut stsd_p = Vec::new();
    stsd_p.extend_from_slice(&1u32.to_be_bytes());
    stsd_p.extend_from_slice(&avc1);
    let mut stsd = Vec::new();
    write_full_box(&mut stsd, b"stsd", 0, 0, &stsd_p);
    stsd
}

fn build_esds(track: &TrackBuild, cfg: &AudioConfig) -> Vec<u8> {
    let mut p = Vec::with_capacity(27);
    // ES_Descriptor (tag 0x03, length 25)
    p.push(0x03);
    p.push(25);
    p.extend_from_slice(&(track.track_id as u16).to_be_bytes());
    p.push(0x00); // flags

    // DecoderConfigDescriptor (tag 0x04, length 17)
    p.push(0x04);
    p.push(17);
    p.push(0x40); // Audio ISO/IEC 14496-3
    p.push(0x15); // streamType = 5 (Audio), upstream = 0, reserved = 1
    p.extend_from_slice(&[0x00, 0x18, 0x00]); // bufferSizeDB
    p.extend_from_slice(&track.max_bitrate.to_be_bytes());
    p.extend_from_slice(&track.avg_bitrate.to_be_bytes());

    // DecoderSpecificInfo (tag 0x05, length 2)
    p.push(0x05);
    p.push(2);
    p.extend_from_slice(&cfg.audio_specific_config);

    // SLConfigDescriptor (tag 0x06, length 1)
    p.push(0x06);
    p.push(1);
    p.push(0x02);

    let mut out = Vec::with_capacity(12 + p.len());
    write_full_box(&mut out, b"esds", 0, 0, &p);
    out
}

fn build_stsd_audio(track: &TrackBuild, cfg: &AudioConfig) -> Vec<u8> {
    let mut mp4a_p = Vec::new();
    mp4a_p.extend_from_slice(&[0u8; 6]); // reserved
    mp4a_p.extend_from_slice(&1u16.to_be_bytes()); // data_reference_index
    mp4a_p.extend_from_slice(&[0u8; 8]); // reserved
    mp4a_p.extend_from_slice(&(cfg.channels as u16).to_be_bytes());
    mp4a_p.extend_from_slice(&16u16.to_be_bytes()); // sample size
    mp4a_p.extend_from_slice(&0u16.to_be_bytes()); // pre_defined
    mp4a_p.extend_from_slice(&0u16.to_be_bytes()); // reserved
    mp4a_p.extend_from_slice(&(cfg.sample_rate << 16).to_be_bytes());
    mp4a_p.extend_from_slice(&build_esds(track, cfg));

    let mut mp4a = Vec::new();
    write_box(&mut mp4a, b"mp4a", &mp4a_p);

    let mut stsd_p = Vec::new();
    stsd_p.extend_from_slice(&1u32.to_be_bytes());
    stsd_p.extend_from_slice(&mp4a);
    let mut stsd = Vec::new();
    write_full_box(&mut stsd, b"stsd", 0, 0, &stsd_p);
    stsd
}

fn build_stts(samples: &[SampleMeta], total_duration: u64) -> Vec<u8> {
    let mut runs: Vec<(u32, u32)> = Vec::new();
    for i in 0..samples.len() {
        let delta = if i + 1 < samples.len() {
            samples[i + 1].dts.saturating_sub(samples[i].dts)
        } else {
            total_duration.saturating_sub(samples[i].dts)
        }
        .min(u32::MAX as u64) as u32;

        if let Some(last) = runs.last_mut() {
            if last.1 == delta {
                last.0 += 1;
                continue;
            }
        }
        runs.push((1, delta));
    }

    let mut p = Vec::with_capacity(4 + runs.len() * 8);
    p.extend_from_slice(&(runs.len() as u32).to_be_bytes());
    for (count, delta) in runs {
        p.extend_from_slice(&count.to_be_bytes());
        p.extend_from_slice(&delta.to_be_bytes());
    }
    let mut out = Vec::with_capacity(12 + p.len());
    write_full_box(&mut out, b"stts", 0, 0, &p);
    out
}

fn build_ctts_if_needed(samples: &[SampleMeta]) -> Vec<u8> {
    if !samples.iter().any(|s| s.cts_offset != 0) {
        return Vec::new();
    }
    let has_negative = samples.iter().any(|s| s.cts_offset < 0);
    let mut runs: Vec<(u32, i32)> = Vec::new();
    for s in samples {
        let off = s.cts_offset.clamp(i32::MIN as i64, i32::MAX as i64) as i32;
        if let Some(last) = runs.last_mut() {
            if last.1 == off {
                last.0 += 1;
                continue;
            }
        }
        runs.push((1, off));
    }

    let mut p = Vec::with_capacity(4 + runs.len() * 8);
    p.extend_from_slice(&(runs.len() as u32).to_be_bytes());
    for (count, off) in runs {
        p.extend_from_slice(&count.to_be_bytes());
        if has_negative {
            p.extend_from_slice(&off.to_be_bytes());
        } else {
            p.extend_from_slice(&(off as u32).to_be_bytes());
        }
    }
    let mut out = Vec::with_capacity(12 + p.len());
    write_full_box(&mut out, b"ctts", if has_negative { 1 } else { 0 }, 0, &p);
    out
}

fn build_stss_if_needed(samples: &[SampleMeta]) -> Vec<u8> {
    let syncs: Vec<u32> = samples
        .iter()
        .enumerate()
        .filter(|(_, s)| s.is_sync)
        .map(|(i, _)| (i + 1) as u32)
        .collect();
    if syncs.is_empty() || syncs.len() == samples.len() {
        return Vec::new();
    }
    let mut p = Vec::with_capacity(4 + syncs.len() * 4);
    p.extend_from_slice(&(syncs.len() as u32).to_be_bytes());
    for idx in syncs {
        p.extend_from_slice(&idx.to_be_bytes());
    }
    let mut out = Vec::with_capacity(12 + p.len());
    write_full_box(&mut out, b"stss", 0, 0, &p);
    out
}

fn build_stsc(runs: &[ChunkRun]) -> Vec<u8> {
    let mut p = Vec::with_capacity(4 + runs.len() * 12);
    p.extend_from_slice(&(runs.len() as u32).to_be_bytes());
    for r in runs {
        p.extend_from_slice(&r.first_chunk.to_be_bytes());
        p.extend_from_slice(&r.samples_per_chunk.to_be_bytes());
        p.extend_from_slice(&1u32.to_be_bytes());
    }
    let mut out = Vec::with_capacity(12 + p.len());
    write_full_box(&mut out, b"stsc", 0, 0, &p);
    out
}

fn build_stsz(samples: &[SampleMeta]) -> Vec<u8> {
    let mut p = Vec::with_capacity(8 + samples.len() * 4);
    p.extend_from_slice(&0u32.to_be_bytes()); // sample_size = 0 (per-sample table)
    p.extend_from_slice(&(samples.len() as u32).to_be_bytes());
    for s in samples {
        p.extend_from_slice(&s.size.to_be_bytes());
    }
    let mut out = Vec::with_capacity(12 + p.len());
    write_full_box(&mut out, b"stsz", 0, 0, &p);
    out
}

fn build_stco_or_co64(chunk_offsets: &[u64], mdat_data_start: u64, use_co64: bool) -> Vec<u8> {
    if use_co64 {
        let mut p = Vec::with_capacity(4 + chunk_offsets.len() * 8);
        p.extend_from_slice(&(chunk_offsets.len() as u32).to_be_bytes());
        for &off in chunk_offsets {
            p.extend_from_slice(&(mdat_data_start + off).to_be_bytes());
        }
        let mut out = Vec::with_capacity(12 + p.len());
        write_full_box(&mut out, b"co64", 0, 0, &p);
        out
    } else {
        let mut p = Vec::with_capacity(4 + chunk_offsets.len() * 4);
        p.extend_from_slice(&(chunk_offsets.len() as u32).to_be_bytes());
        for &off in chunk_offsets {
            p.extend_from_slice(&((mdat_data_start + off) as u32).to_be_bytes());
        }
        let mut out = Vec::with_capacity(12 + p.len());
        write_full_box(&mut out, b"stco", 0, 0, &p);
        out
    }
}

fn build_trak_video(
    track: &TrackBuild,
    cfg: &VideoConfig,
    mdat_data_start: u64,
    use_co64: bool,
) -> Vec<u8> {
    let mut stbl_p = Vec::new();
    stbl_p.extend_from_slice(&build_stsd_video(cfg));
    stbl_p.extend_from_slice(&build_stts(&track.samples, track.duration_ticks));
    stbl_p.extend_from_slice(&build_ctts_if_needed(&track.samples));
    stbl_p.extend_from_slice(&build_stss_if_needed(&track.samples));
    stbl_p.extend_from_slice(&build_stsc(&track.chunk_runs));
    stbl_p.extend_from_slice(&build_stsz(&track.samples));
    stbl_p.extend_from_slice(&build_stco_or_co64(
        &track.chunk_offsets,
        mdat_data_start,
        use_co64,
    ));

    let mut stbl = Vec::new();
    write_box(&mut stbl, b"stbl", &stbl_p);

    let mut vmhd = Vec::new();
    write_full_box(&mut vmhd, b"vmhd", 0, 1, &[0u8; 8]);

    let mut minf_p = Vec::new();
    minf_p.extend_from_slice(&vmhd);
    minf_p.extend_from_slice(&build_dinf());
    minf_p.extend_from_slice(&stbl);
    let mut minf = Vec::new();
    write_box(&mut minf, b"minf", &minf_p);

    let mut mdia_p = Vec::new();
    mdia_p.extend_from_slice(&build_mdhd(track.timescale, track.duration_ticks));
    mdia_p.extend_from_slice(&build_hdlr(b"vide", b"VideoHandler\0"));
    mdia_p.extend_from_slice(&minf);
    let mut mdia = Vec::new();
    write_box(&mut mdia, b"mdia", &mdia_p);

    let mut trak_p = Vec::new();
    trak_p.extend_from_slice(&build_tkhd(track, cfg.width, cfg.height, false));
    trak_p.extend_from_slice(&build_edts_if_needed(track));
    trak_p.extend_from_slice(&mdia);

    let mut trak = Vec::new();
    write_box(&mut trak, b"trak", &trak_p);
    trak
}

fn build_trak_audio(
    track: &TrackBuild,
    cfg: &AudioConfig,
    mdat_data_start: u64,
    use_co64: bool,
) -> Vec<u8> {
    let mut stbl_p = Vec::new();
    stbl_p.extend_from_slice(&build_stsd_audio(track, cfg));
    stbl_p.extend_from_slice(&build_stts(&track.samples, track.duration_ticks));
    stbl_p.extend_from_slice(&build_stsc(&track.chunk_runs));
    stbl_p.extend_from_slice(&build_stsz(&track.samples));
    stbl_p.extend_from_slice(&build_stco_or_co64(
        &track.chunk_offsets,
        mdat_data_start,
        use_co64,
    ));

    let mut stbl = Vec::new();
    write_box(&mut stbl, b"stbl", &stbl_p);

    let mut smhd = Vec::new();
    write_full_box(&mut smhd, b"smhd", 0, 0, &[0u8; 4]);

    let mut minf_p = Vec::new();
    minf_p.extend_from_slice(&smhd);
    minf_p.extend_from_slice(&build_dinf());
    minf_p.extend_from_slice(&stbl);
    let mut minf = Vec::new();
    write_box(&mut minf, b"minf", &minf_p);

    let mut mdia_p = Vec::new();
    mdia_p.extend_from_slice(&build_mdhd(track.timescale, track.duration_ticks));
    mdia_p.extend_from_slice(&build_hdlr(b"soun", b"SoundHandler\0"));
    mdia_p.extend_from_slice(&minf);
    let mut mdia = Vec::new();
    write_box(&mut mdia, b"mdia", &mdia_p);

    let mut trak_p = Vec::new();
    trak_p.extend_from_slice(&build_tkhd(track, 0, 0, true));
    trak_p.extend_from_slice(&build_edts_if_needed(track));
    trak_p.extend_from_slice(&mdia);

    let mut trak = Vec::new();
    write_box(&mut trak, b"trak", &trak_p);
    trak
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_ts_packet(pid: u16, pusi: bool, cc: u8, payload: &[u8]) -> Vec<u8> {
        let mut pkt = vec![0xFFu8; TS_PACKET_SIZE];
        pkt[0] = TS_SYNC_BYTE;
        pkt[1] = (if pusi { 0x40 } else { 0x00 }) | ((pid >> 8) as u8 & 0x1F);
        pkt[2] = (pid & 0xFF) as u8;

        let max_payload = TS_PACKET_SIZE - 4;
        if payload.len() >= max_payload {
            pkt[3] = 0x10 | (cc & 0x0F);
            pkt[4..].copy_from_slice(&payload[..max_payload]);
        } else {
            // Use adaptation field stuffing so payload ends cleanly at packet boundary.
            let stuff = max_payload - payload.len();
            pkt[3] = 0x30 | (cc & 0x0F);
            if stuff == 1 {
                pkt[4] = 0;
                pkt[5..].copy_from_slice(payload);
            } else {
                pkt[4] = (stuff - 1) as u8;
                pkt[5] = 0x00; // adaptation flags
                for b in &mut pkt[6..4 + stuff] {
                    *b = 0xFF;
                }
                pkt[4 + stuff..].copy_from_slice(payload);
            }
        }
        pkt
    }

    fn encode_pes_pts_dts(pts: u64, dts: Option<u64>, payload: &[u8]) -> Vec<u8> {
        let mut pes = vec![0x00, 0x00, 0x01, 0xE0, 0x00, 0x00, 0x80];
        let has_dts = dts.is_some();
        pes.push(if has_dts { 0xC0 } else { 0x80 });
        pes.push(if has_dts { 10 } else { 5 });
        let write_ts = |out: &mut Vec<u8>, marker: u8, ts: u64| {
            out.push((marker << 4) | (((ts >> 30) as u8 & 0x07) << 1) | 1);
            out.push(((ts >> 22) & 0xFF) as u8);
            out.push((((ts >> 15) as u8 & 0x7F) << 1) | 1);
            out.push(((ts >> 7) & 0xFF) as u8);
            out.push((((ts as u8) & 0x7F) << 1) | 1);
        };
        write_ts(&mut pes, if has_dts { 0x03 } else { 0x02 }, pts);
        if let Some(d) = dts {
            write_ts(&mut pes, 0x01, d);
        }
        pes.extend_from_slice(payload);
        pes
    }

    fn find_box<'a>(mut data: &'a [u8], target: &[u8; 4]) -> Option<&'a [u8]> {
        while data.len() >= 8 {
            let size = u32::from_be_bytes([data[0], data[1], data[2], data[3]]) as usize;
            if size < 8 || size > data.len() {
                return None;
            }
            if &data[4..8] == target {
                return Some(&data[8..size]);
            }
            data = &data[size..];
        }
        None
    }

    #[test]
    fn test_annex_b_splitting() {
        let data = [
            0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x1F, // SPS (4-byte SC)
            0x00, 0x00, 0x01, 0x68, 0xEE, 0x3C, // PPS (3-byte SC)
            0x00, 0x00, 0x00, 0x01, 0x65, 0x88, // IDR
        ];
        let nalus = split_annex_b(&data);
        assert_eq!(nalus.len(), 3);
        assert_eq!(nalus[0], &[0x67, 0x64, 0x00, 0x1F]);
        assert_eq!(nalus[1], &[0x68, 0xEE, 0x3C]);
        assert_eq!(nalus[2], &[0x65, 0x88]);
    }

    #[test]
    fn test_parse_h264_sps_1280x720() {
        // Valid Baseline/High SPS encoding 1280x720 (80x45 MBs, no crop)
        let sps = [
            0x67, 0x64, 0x00, 0x1F, 0xAC, 0xD9, 0x40, 0x50, 0x05, 0xBB, 0x01, 0x10, 0x00, 0x00,
            0x03, 0x00, 0x10, 0x00, 0x00, 0x03, 0x03, 0x00, 0xF1, 0x83, 0x19, 0x60,
        ];
        let parsed = parse_h264_sps(&sps).expect("SPS should parse");
        assert_eq!(parsed.width, 1280);
        assert_eq!(parsed.height, 720);
        assert_eq!(parsed.profile_idc, 100);
    }

    #[test]
    fn test_remux_synthetic_ts_to_faststart_mp4() {
        let dir = std::env::temp_dir().join(format!("paheflow_muxer_test_{}", fastrand::u64(..)));
        fs::create_dir_all(&dir).unwrap();
        let ts_path = dir.join("input.ts");
        let mp4_path = dir.join("output.mp4");

        // PAT: program 1 -> PMT PID 0x1000
        let pat_sec = [
            0x00, // pointer_field
            0x00, 0xB0, 0x0D, // table_id=0, section_length=13
            0x00, 0x01, 0xC1, 0x00, 0x00, // transport_stream_id=1
            0x00, 0x01, 0xF0, 0x00, // program 1 -> PID 0x1000
            0x00, 0x00, 0x00, 0x00, // CRC placeholder
        ];
        // PMT: H.264 on 0x0100, AAC on 0x0101
        let pmt_sec = [
            0x00, // pointer_field
            0x02, 0xB0, 0x17, // table_id=2, section_length=23
            0x00, 0x01, 0xC1, 0x00, 0x00, 0xE1, 0x00, 0xF0, 0x00, // PCR=0x0100
            0x1B, 0xE1, 0x00, 0xF0, 0x00, // H.264 PID 0x0100
            0x0F, 0xE1, 0x01, 0xF0, 0x00, // AAC ADTS PID 0x0101
            0x00, 0x00, 0x00, 0x00, // CRC placeholder
        ];

        let sps_pps_idr = [
            0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x1F, 0xAC, 0xD9, 0x40, 0x50, 0x05, 0xBB,
            0x01, 0x10, 0x00, 0x00, 0x03, 0x00, 0x10, 0x00, 0x00, 0x03, 0x03, 0x00, 0xF1, 0x83,
            0x19, 0x60, // SPS 1280x720
            0x00, 0x00, 0x00, 0x01, 0x68, 0xEE, 0x3C, 0x80, // PPS
            0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21, // IDR
        ];
        let p_frame = [0x00, 0x00, 0x00, 0x01, 0x41, 0x9A, 0x22, 0x11];

        // 2 ADTS AAC-LC 48kHz stereo frames back-to-back (each 10 bytes total = 7 hdr + 3 payload)
        let adts_frame = [0xFF, 0xF1, 0x4C, 0x80, 0x01, 0x5F, 0xFC, 0xDE, 0x04, 0x00];
        let mut two_adts = Vec::new();
        two_adts.extend_from_slice(&adts_frame);
        two_adts.extend_from_slice(&adts_frame);

        let mut ts_bytes = Vec::new();
        ts_bytes.extend_from_slice(&make_ts_packet(0x0000, true, 0, &pat_sec));
        ts_bytes.extend_from_slice(&make_ts_packet(0x1000, true, 0, &pmt_sec));
        ts_bytes.extend_from_slice(&make_ts_packet(
            0x0100,
            true,
            0,
            &encode_pes_pts_dts(93750, Some(90000), &sps_pps_idr),
        ));
        ts_bytes.extend_from_slice(&make_ts_packet(
            0x0101,
            true,
            0,
            &encode_pes_pts_dts(90000, None, &two_adts),
        ));
        ts_bytes.extend_from_slice(&make_ts_packet(
            0x0100,
            true,
            1,
            &encode_pes_pts_dts(93750 + 3750, Some(93750), &p_frame),
        ));

        fs::write(&ts_path, &ts_bytes).unwrap();
        let stop = AtomicBool::new(false);
        remux_ts_to_mp4(&ts_path, &mp4_path, &stop).expect("Native muxer should succeed");

        let mp4 = fs::read(&mp4_path).unwrap();
        assert!(mp4.len() > 128);
        assert_eq!(&mp4[4..8], b"ftyp");

        // Verify `+faststart` layout: `ftyp` -> `moov` -> `mdat`.
        let ftyp_size = u32::from_be_bytes([mp4[0], mp4[1], mp4[2], mp4[3]]) as usize;
        assert_eq!(&mp4[ftyp_size + 4..ftyp_size + 8], b"moov");
        let moov_size = u32::from_be_bytes([
            mp4[ftyp_size],
            mp4[ftyp_size + 1],
            mp4[ftyp_size + 2],
            mp4[ftyp_size + 3],
        ]) as usize;
        let mdat_pos = ftyp_size + moov_size;
        assert_eq!(&mp4[mdat_pos + 4..mdat_pos + 8], b"mdat");

        let moov_payload = find_box(&mp4, b"moov").expect("moov missing");
        assert!(find_box(moov_payload, b"mvhd").is_some());
        assert!(find_box(moov_payload, b"trak").is_some());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_remux_cancels_cleanly() {
        let dir = std::env::temp_dir().join(format!("paheflow_muxer_cancel_{}", fastrand::u64(..)));
        fs::create_dir_all(&dir).unwrap();
        let ts_path = dir.join("input.ts");
        let mp4_path = dir.join("output.mp4");
        fs::write(&ts_path, [0u8; 188]).unwrap();

        let stop = AtomicBool::new(true);
        let err = remux_ts_to_mp4(&ts_path, &mp4_path, &stop).unwrap_err();
        assert!(err.contains("Cancelled"));
        assert!(!mp4_path.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_remux_multipacket_pes_and_discontinuity() {
        let dir = std::env::temp_dir().join(format!("paheflow_muxer_multi_{}", fastrand::u64(..)));
        fs::create_dir_all(&dir).unwrap();
        let ts_path = dir.join("multi.ts");
        let mp4_path = dir.join("multi.mp4");

        let pat_sec = [
            0x00, 0x00, 0xB0, 0x0D, 0x00, 0x01, 0xC1, 0x00, 0x00, 0x00, 0x01, 0xF0, 0x00, 0x00,
            0x00, 0x00, 0x00,
        ];
        let pmt_sec = [
            0x00, 0x02, 0xB0, 0x12, 0x00, 0x01, 0xC1, 0x00, 0x00, 0xE1, 0x00, 0xF0, 0x00, 0x1B,
            0xE1, 0x00, 0xF0, 0x00, 0x00, 0x00, 0x00, 0x00,
        ];

        // Large IDR frame (> 400 bytes) that spans 3 TS packets.
        let mut big_idr = vec![
            0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x1F, 0xAC, 0xD9, 0x40, 0x50, 0x05, 0xBB,
            0x01, 0x10, 0x00, 0x00, 0x03, 0x00, 0x10, 0x00, 0x00, 0x03, 0x03, 0x00, 0xF1, 0x83,
            0x19, 0x60, 0x00, 0x00, 0x00, 0x01, 0x68, 0xEE, 0x3C, 0x80, 0x00, 0x00, 0x00, 0x01,
            0x65,
        ];
        big_idr.resize(420, 0xAA);
        let big_pes = encode_pes_pts_dts(900_000, Some(900_000), &big_idr);

        let mut ts_bytes = Vec::new();
        ts_bytes.extend_from_slice(&make_ts_packet(0x0000, true, 0, &pat_sec));
        ts_bytes.extend_from_slice(&make_ts_packet(0x1000, true, 0, &pmt_sec));

        let mut cc = 0u8;
        for (i, chunk) in big_pes.chunks(TS_PACKET_SIZE - 4).enumerate() {
            ts_bytes.extend_from_slice(&make_ts_packet(0x0100, i == 0, cc, chunk));
            cc = (cc + 1) & 0x0F;
        }

        // Next frame simulates a segment timeline discontinuity reset back to PTS=0.
        let p_frame = [0x00, 0x00, 0x00, 0x01, 0x41, 0x9A, 0x22, 0x11];
        ts_bytes.extend_from_slice(&make_ts_packet(
            0x0100,
            true,
            cc,
            &encode_pes_pts_dts(0, Some(0), &p_frame),
        ));

        fs::write(&ts_path, &ts_bytes).unwrap();
        let stop = AtomicBool::new(false);
        remux_ts_to_mp4(&ts_path, &mp4_path, &stop).expect("Multi-packet PES remux should succeed");

        let mp4 = fs::read(&mp4_path).unwrap();
        let moov = find_box(&mp4, b"moov").expect("moov missing");
        let trak = find_box(moov, b"trak").expect("trak missing");
        let mdia = find_box(trak, b"mdia").expect("mdia missing");
        let minf = find_box(mdia, b"minf").expect("minf missing");
        let stbl = find_box(minf, b"stbl").expect("stbl missing");
        let stsz = find_box(stbl, b"stsz").expect("stsz missing");
        let sample_count = u32::from_be_bytes([stsz[8], stsz[9], stsz[10], stsz[11]]);
        assert_eq!(sample_count, 2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_remux_real_ffmpeg_ts_roundtrip_if_available() {
        let Some(ffmpeg) = crate::hls::find_ffmpeg() else {
            return;
        };
        let dir = std::env::temp_dir().join(format!("paheflow_muxer_real_{}", fastrand::u64(..)));
        fs::create_dir_all(&dir).unwrap();
        let ts_path = dir.join("real.ts");
        let mp4_path = dir.join("real.mp4");

        // Generate a 2-second H.264 (Main/High with B-frames) + AAC 48kHz MPEG-TS.
        let gen_status = std::process::Command::new(&ffmpeg)
            .args([
                "-y",
                "-f",
                "lavfi",
                "-i",
                "testsrc=size=640x360:rate=24:duration=2",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:sample_rate=48000:duration=2",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-bf",
                "2",
                "-c:a",
                "aac",
                "-b:a",
                "128k",
                "-f",
                "mpegts",
            ])
            .arg(&ts_path)
            .output()
            .expect("ffmpeg generate failed");
        if !gen_status.status.success() {
            let _ = fs::remove_dir_all(&dir);
            return;
        }

        let stop = AtomicBool::new(false);
        remux_ts_to_mp4(&ts_path, &mp4_path, &stop).expect("Native muxer failed on real TS");

        // Verify the muxed MP4 decodes cleanly with zero errors in ffmpeg.
        let decode_out = std::process::Command::new(&ffmpeg)
            .args(["-v", "error", "-i"])
            .arg(&mp4_path)
            .args(["-f", "null", "-"])
            .output()
            .expect("ffmpeg decode check failed");
        let stderr = String::from_utf8_lossy(&decode_out.stderr);
        assert!(
            decode_out.status.success() && stderr.trim().is_empty(),
            "ffmpeg reported decode errors on native MP4: {}",
            stderr
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remux_segments_to_mp4_matches_single_file_output() {
        let dir = std::env::temp_dir().join(format!("paheflow_seg_mux_{}", fastrand::u64(..)));
        let seg_dir = dir.join("segs");
        fs::create_dir_all(&seg_dir).unwrap();

        let pat_sec = [
            0x00, 0x00, 0xB0, 0x0D, 0x00, 0x01, 0xC1, 0x00, 0x00, 0x00, 0x01, 0xF0, 0x00, 0x00,
            0x00, 0x00, 0x00,
        ];
        let pmt_sec = [
            0x00, 0x02, 0xB0, 0x17, 0x00, 0x01, 0xC1, 0x00, 0x00, 0xE1, 0x00, 0xF0, 0x00, 0x1B,
            0xE1, 0x00, 0xF0, 0x00, 0x0F, 0xE1, 0x01, 0xF0, 0x00, 0x00, 0x00, 0x00, 0x00,
        ];
        let sps_pps_idr = [
            0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x1F, 0xAC, 0xD9, 0x40, 0x50, 0x05, 0xBB,
            0x01, 0x10, 0x00, 0x00, 0x03, 0x00, 0x10, 0x00, 0x00, 0x03, 0x03, 0x00, 0xF1, 0x83,
            0x19, 0x60, 0x00, 0x00, 0x00, 0x01, 0x68, 0xEE, 0x3C, 0x80, 0x00, 0x00, 0x00, 0x01,
            0x65, 0x88, 0x84, 0x21,
        ];
        let p_frame = [0x00, 0x00, 0x00, 0x01, 0x41, 0x9A, 0x22, 0x11];
        let adts_frame = [0xFF, 0xF1, 0x4C, 0x80, 0x01, 0x5F, 0xFC, 0xDE, 0x04, 0x00];
        let mut ts_bytes = Vec::new();
        ts_bytes.extend_from_slice(&make_ts_packet(0x0000, true, 0, &pat_sec));
        ts_bytes.extend_from_slice(&make_ts_packet(0x1000, true, 0, &pmt_sec));
        ts_bytes.extend_from_slice(&make_ts_packet(0x0100, true, 0, &encode_pes_pts_dts(93750, Some(90000), &sps_pps_idr)));
        ts_bytes.extend_from_slice(&make_ts_packet(0x0101, true, 0, &encode_pes_pts_dts(90000, None, &adts_frame)));
        ts_bytes.extend_from_slice(&make_ts_packet(0x0100, true, 1, &encode_pes_pts_dts(97500, Some(93750), &p_frame)));
        ts_bytes.extend_from_slice(&make_ts_packet(0x0101, true, 1, &encode_pes_pts_dts(91920, None, &adts_frame)));
        let single_ts = dir.join("single.ts");
        fs::write(&single_ts, &ts_bytes).unwrap();

        // Split the synthetic TS across 4 segment files at packet boundaries
        let total_pkts = ts_bytes.len() / TS_PACKET_SIZE;
        let num_segs = 4usize;
        let pkts_per_seg = (total_pkts / num_segs).max(1);
        let mut offset = 0usize;
        let mut created = 0usize;
        for idx in 0..num_segs {
            let end = if idx + 1 == num_segs {
                ts_bytes.len()
            } else {
                (offset + pkts_per_seg * TS_PACKET_SIZE).min(ts_bytes.len())
            };
            if offset < end {
                fs::write(seg_dir.join(format!("{:06}.ts", created)), &ts_bytes[offset..end])
                    .unwrap();
                created += 1;
                offset = end;
            }
        }

        let stop = AtomicBool::new(false);
        let mp4_from_single = dir.join("single.mp4");
        let mp4_from_segs = dir.join("segs.mp4");
        remux_ts_to_mp4(&single_ts, &mp4_from_single, &stop).unwrap();
        remux_segments_to_mp4(&seg_dir, created, &mp4_from_segs, &stop).unwrap();

        let bytes_single = fs::read(&mp4_from_single).unwrap();
        let bytes_segs = fs::read(&mp4_from_segs).unwrap();
        assert_eq!(
            bytes_single, bytes_segs,
            "Streaming segment remux should produce identical MP4 to concatenated TS remux"
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
