// The few Sprites API calls Red Phone needs. `api` is either a connector's
// gateway_base_url (no token here) or https://api.sprites.dev/v1 with a token.

export function createSprites({ api, token, fetchImpl = fetch }) {
  const base = api.replace(/\/$/, '');

  async function call(method, path, body, timeoutMs = 120_000) {
    const response = await fetchImpl(`${base}${path}`, {
      method,
      headers: {
        'Sprites-Api-Version': '2026-12-01',
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await response.text();
    if (!response.ok) {
      throw Object.assign(new Error(`Sprites ${method} ${path}: ${response.status} ${text.slice(0, 300)}`), { status: response.status });
    }
    return text;
  }

  // Streaming routes answer 200 and may still end with an error event.
  async function stream(path, body, finalType, timeoutMs) {
    const events = (await call('POST', path, body, timeoutMs)).split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const failed = events.find((e) => e.type === 'error');
    if (failed) throw new Error(`Sprites ${path}: ${JSON.stringify(failed.error ?? failed)}`);
    const last = finalType && events.findLast((e) => e.type === finalType);
    if (finalType && !last) throw new Error(`Sprites ${path}: ended without "${finalType}"`);
    return last;
  }

  const at = (name) => `/sprites/${encodeURIComponent(name)}`;
  return {
    async exec(name, { command, argv, dir, timeoutMs = 60_000 }) {
      const { exit_status, stdout = '', stderr = '' } = await stream(
        `${at(name)}/exec`, { command, argv, dir, stream: false, timeout_ms: timeoutMs }, 'exec', timeoutMs + 60_000
      );
      return { code: exit_status, stdout, stderr };
    },
    checkpoint: (name, id, comment) => stream(`${at(name)}/checkpoint`, { id, comment }),
    fork: (name, id, copy) => stream(`${at(name)}/fork`, { id, new_sprite_name: copy }),
    restore: (name, id) => stream(`${at(name)}/restore`, { id }),
    async remove(name) {
      await call('DELETE', at(name)).catch((error) => { if (error.status !== 404) throw error; });
    }
  };
}
