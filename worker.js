/**
 * Cloudflare Worker: 静的サイト配信 + /api/analyze + /api/notes (KV 配信API)
 * 必要なバインディング:
 *   - ASSETS (wrangler.toml の [assets])
 *   - NOTES_KV (wrangler.toml の [[kv_namespaces]])
 * 必要な Secrets / Environment variables:
 *   - GEMINI_API_KEY (必須)
 *   - PUBLISH_PASSWORD (任意: 設定すると配信・削除にパスワードが必要になります)
 */

const MODEL = 'gemini-helium';
const INDEX_KEY = 'notes:index';
const NOTE_PREFIX = 'note:';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Publish-Password'
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS
    }
  });
}

function checkPublishPassword(request, env) {
  const required = (env?.PUBLISH_PASSWORD || '').trim();
  if (!required) return true; // 未設定なら誰でも配信可能
  const provided = (request.headers.get('X-Publish-Password') || '').trim();
  return provided === required;
}

function checkKv(env) {
  if (!env?.NOTES_KV) {
    return jsonResponse(
      { error: 'Cloudflare KV (NOTES_KV) がバインドされていません。wrangler.toml を確認してください。' },
      500
    );
  }
  return null;
}

async function getIndexList(env) {
  const raw = await env.NOTES_KV.get(INDEX_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function handleAnalyze(request, env) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'Method Not Allowed' }, 405);
  }

  try {
    const apiKey = (env?.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      return jsonResponse(
        { error: 'Cloudflareの環境変数 GEMINI_API_KEY が設定されていません。' },
        500
      );
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'リクエストJSONの形式が不正です。' }, 400);
    }

    const parts = body?.parts;
    if (!Array.isArray(parts) || parts.length === 0) {
      return jsonResponse({ error: '解析対象のテキストまたは画像がありません。' }, 400);
    }

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;

    let res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: 0.1,
          maxOutputTokens: 32768,
          responseMimeType: 'application/json',
          thinkingConfig: { thinkingLevel: 'medium' }
        }
      })
    });

    if (res.status === 400) {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts }],
          generationConfig: {
            temperature: 0.1,
            maxOutputTokens: 16384,
            responseMimeType: 'application/json'
          }
        })
      });
    }

    if (!res.ok) {
      let detail = `Gemini API エラー (HTTP ${res.status})`;
      try {
        const errJson = await res.json();
        detail = errJson?.error?.message || detail;
      } catch {}
      return jsonResponse({ error: detail }, res.status);
    }

    const data = await res.json();
    const candidateParts = data?.candidates?.[0]?.content?.parts || [];
    const text = candidateParts
      .filter((p) => !p.thought && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n')
      .trim();

    if (!text) {
      return jsonResponse({ error: 'AIから有効なテキスト応答が得られませんでした。' }, 502);
    }

    return jsonResponse({ text }, 200);
  } catch (err) {
    return jsonResponse(
      { error: `サーバー処理エラー: ${err?.message || 'Unknown error'}` },
      500
    );
  }
}

async function handleNotes(request, env, noteId) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const kvError = checkKv(env);
  if (kvError) return kvError;

  // GET /api/notes (一覧取得)
  if (request.method === 'GET' && !noteId) {
    const notes = await getIndexList(env);
    return jsonResponse({ notes }, 200);
  }

  // GET /api/notes/:id (単一ノート取得)
  if (request.method === 'GET' && noteId) {
    const raw = await env.NOTES_KV.get(`${NOTE_PREFIX}${noteId}`);
    if (!raw) {
      return jsonResponse({ error: '指定されたノートが見つかりません。' }, 404);
    }
    return new Response(raw, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...CORS_HEADERS
      }
    });
  }

  // POST /api/notes (配信・保存)
  if (request.method === 'POST' && !noteId) {
    if (!checkPublishPassword(request, env)) {
      return jsonResponse({ error: '配信用パスワードが正しくありません。' }, 401);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'JSONの形式が不正です。' }, 400);
    }

    const note = body?.note;
    if (!note || !Array.isArray(note.sentences) || note.sentences.length === 0) {
      return jsonResponse({ error: '配信するノートデータが不正です。' }, 400);
    }

    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const title = String(note.title || '英語予習ノート').trim().slice(0, 100);
    const createdAt = note.createdAt || new Date().toISOString();

    const storedNote = {
      id,
      title,
      createdAt,
      sentences: note.sentences
    };

    await env.NOTES_KV.put(`${NOTE_PREFIX}${id}`, JSON.stringify(storedNote));

    const indexList = await getIndexList(env);
    const entry = {
      id,
      title,
      createdAt,
      sentenceCount: note.sentences.length
    };
    const nextList = [entry, ...indexList].slice(0, 100);
    await env.NOTES_KV.put(INDEX_KEY, JSON.stringify(nextList));

    return jsonResponse({ ok: true, entry, note: storedNote }, 201);
  }

  // DELETE /api/notes/:id (削除)
  if (request.method === 'DELETE' && noteId) {
    if (!checkPublishPassword(request, env)) {
      return jsonResponse({ error: '削除用パスワードが正しくありません。' }, 401);
    }

    await env.NOTES_KV.delete(`${NOTE_PREFIX}${noteId}`);
    const indexList = await getIndexList(env);
    const nextList = indexList.filter((item) => item.id !== noteId);
    await env.NOTES_KV.put(INDEX_KEY, JSON.stringify(nextList));

    return jsonResponse({ ok: true }, 200);
  }

  return jsonResponse({ error: 'Method Not Allowed' }, 405);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/analyze') {
      return handleAnalyze(request, env);
    }

    if (url.pathname === '/api/notes') {
      return handleNotes(request, env, null);
    }

    if (url.pathname.startsWith('/api/notes/')) {
      const noteId = decodeURIComponent(url.pathname.slice('/api/notes/'.length));
      if (noteId) {
        return handleNotes(request, env, noteId);
      }
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('Not Found', { status: 404 });
  }
};
