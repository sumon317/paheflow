export function getAppToken(): string {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="app-token"]');
  return meta?.content?.trim() || '';
}

export function thumbProxyUrl(rawUrl?: string | null): string {
  if (!rawUrl) return '';
  return `/api/thumb?url=${encodeURIComponent(rawUrl)}&token=${encodeURIComponent(getAppToken())}`;
}

export function isCloudflareMessage(msg: string): boolean {
  const lower = (msg || '').toLowerCase();
  return (
    lower.includes('cloudflare') ||
    lower.includes('cf_clearance') ||
    lower.includes('ddos-guard') ||
    lower.includes('http 403') ||
    lower.includes('just a moment')
  );
}

export async function apiGet<T>(url: string): Promise<T> {
  const res = await fetch(url, {
    headers: { 'X-App-Token': getAppToken() },
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

export async function apiPost<T>(url: string, body: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-App-Token': getAppToken(),
    },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

export function formatEpisodesRange(eps: string[]): string {
  if (!eps.length) return '';
  const nums = eps.map((e) => Number(e));
  if (nums.some((n) => !Number.isInteger(n))) {
    return eps.join(',');
  }
  const sorted = [...nums].sort((a, b) => a - b);
  const ranges: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === prev + 1) {
      prev = sorted[i];
    } else {
      ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = prev = sorted[i];
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
  return ranges.join(',');
}
