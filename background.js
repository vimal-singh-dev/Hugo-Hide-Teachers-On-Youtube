(() => {
  "use strict";

  const MAX_IMAGE_DATA_URL_LEN = 5 * 1024 * 1024;
  const MAX_PROMPT_LEN = 1000;
  const API_TIMEOUT_MS = 25000;
  const IMAGE_DATA_URL_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

  function sanitizeError(err, apiKey) {
    let msg = err?.name === "AbortError" ? "AI request timed out." : err?.message || String(err);
    if (apiKey && msg.includes(apiKey)) {
      msg = msg.split(apiKey).join("[REDACTED]");
    }
    return msg;
  }

  function isAllowedSender(sender) {
    if (!sender || sender.id !== chrome.runtime.id || !sender.url) return false;
    try {
      const senderOrigin = new URL(sender.url).origin;
      const extOrigin = new URL(chrome.runtime.getURL("")).origin;
      return senderOrigin === "https://www.youtube.com" || senderOrigin === extOrigin;
    } catch {
      return false;
    }
  }

  async function fetchWithTimeout(url, options) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function explainWithGemini(apiKey, imageDataUrl, promptText) {
    const commaIdx = imageDataUrl.indexOf(",");
    const header = imageDataUrl.slice(0, commaIdx);
    const mimeMatch = header.match(/^data:(image\/(?:png|jpeg|webp));base64$/);
    const mimeType = mimeMatch ? mimeMatch[1] : "image/png";
    const base64 = imageDataUrl.slice(commaIdx + 1);

    const url =
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent";

    const res = await fetchWithTimeout(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              {
                text:
                  promptText ||
                  "You are a concise, helpful lecture tutor. Explain what is shown in this cropped lecture board image clearly and step by step.",
              },
              {
                inline_data: {
                  mime_type: mimeType,
                  data: base64,
                },
              },
            ],
          },
        ],
      }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error?.message || `Gemini API error (${res.status})`);
    }

    const text =
      data?.candidates?.[0]?.content?.parts
        ?.map((p) => p.text || "")
        .join("\n")
        .trim() || "";
    if (!text) {
      throw new Error("Gemini returned an empty explanation.");
    }
    return text;
  }

  async function explainWithOpenAI(apiKey, imageDataUrl, promptText) {
    const res = await fetchWithTimeout("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        max_tokens: 700,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text:
                  promptText ||
                  "You are a concise, helpful lecture tutor. Explain what is shown in this cropped lecture board image clearly and step by step.",
              },
              {
                type: "image_url",
                image_url: { url: imageDataUrl },
              },
            ],
          },
        ],
      }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error?.message || `OpenAI API error (${res.status})`);
    }

    const text = data?.choices?.[0]?.message?.content?.trim() || "";
    if (!text) {
      throw new Error("OpenAI returned an empty explanation.");
    }
    return text;
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.type !== "EXPLAIN_BOARD_REGION") return false;
    if (!isAllowedSender(sender)) {
      sendResponse({ ok: false, error: "Unauthorized sender." });
      return false;
    }

    let activeKey = "";
    (async () => {
      try {
        const stored = await chrome.storage.local.get({
          aiProvider: "gemini",
          aiApiKey: "",
        });
        const provider = (stored.aiProvider || "gemini").toLowerCase();
        const apiKey = (stored.aiApiKey || "").trim();
        activeKey = apiKey;

        if (!apiKey || /[\r\n\x00-\x1f]/.test(apiKey)) {
          sendResponse({
            ok: false,
            needsKey: !apiKey,
            error: !apiKey
              ? "No API key configured. Add a Gemini or OpenAI key in Hugo's Timeline tab."
              : "Invalid API key format.",
          });
          return;
        }

        if (provider !== "gemini" && provider !== "openai") {
          sendResponse({ ok: false, error: "Unsupported AI provider." });
          return;
        }

        const imageDataUrl = typeof msg.imageDataUrl === "string" ? msg.imageDataUrl : "";
        if (
          !imageDataUrl ||
          imageDataUrl.length > MAX_IMAGE_DATA_URL_LEN ||
          !IMAGE_DATA_URL_RE.test(imageDataUrl)
        ) {
          sendResponse({ ok: false, error: "Invalid or oversized board image." });
          return;
        }

        const rawPrompt = typeof msg.prompt === "string" ? msg.prompt.trim() : "";
        const safePrompt = rawPrompt.slice(0, MAX_PROMPT_LEN);

        const answer =
          provider === "openai"
            ? await explainWithOpenAI(apiKey, imageDataUrl, safePrompt)
            : await explainWithGemini(apiKey, imageDataUrl, safePrompt);

        sendResponse({ ok: true, answer, provider });
      } catch (err) {
        sendResponse({ ok: false, error: sanitizeError(err, activeKey) });
      }
    })();

    return true;
  });
})();
