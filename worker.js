/**
 * Cloudflare Pages Function: /api/analyze
 * 環境変数 GEMINI_API_KEY を使ってサーバー側から Gemini API を呼び出します。
 */

const MODEL = 'gemini-helium';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS
    }
  });
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequestPost(context) {
  try {
    const apiKey = (context.env?.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      return jsonResponse(
        { error: 'Cloudflareの環境変数 GEMINI_API_KEY が設定されていません。' },
        500
      );
    }

    let body;
    try {
      body = await context.request.json();
    } catch {
      return jsonResponse({ error: 'リクエストJSONの形式が不正です。' }, 400);
    }

    const parts = body?.parts;
    if (!Array.isArray(parts) || parts.length === 0) {
      return jsonResponse({ error: '解析対象のテキストまたは画像がありません。' }, 400);
    }

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;

    // 思考レベル medium でリクエスト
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

    // thinkingConfig が未対応等で 400 になった場合は外して再試行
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
