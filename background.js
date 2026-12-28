(() => {
  "use strict";

  async function explainWithGemini(apiKey, imageDataUrl, promptText) {
    const base64 = imageDataUrl.replace(/^data:image\/\w+;base64,/, "");
    const url =
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" +
      encodeURIComponent(apiKey);

    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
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
                  mime_type: "image/png",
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
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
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

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== "EXPLAIN_BOARD_REGION") return false;

    (async () => {
      try {
        const stored = await chrome.storage.local.get({
          aiProvider: "gemini",
          aiApiKey: "",
        });
        const provider = (msg.provider || stored.aiProvider || "gemini").toLowerCase();
        const apiKey = (msg.apiKey || stored.aiApiKey || "").trim();

        if (!apiKey) {
          sendResponse({
            ok: false,
            needsKey: true,
            error: "No API key configured. Add a Gemini or OpenAI key in Hugo's Timeline tab.",
          });
          return;
        }

        if (!msg.imageDataUrl) {
          sendResponse({ ok: false, error: "Missing cropped board image." });
          return;
        }

        const answer =
          provider === "openai"
            ? await explainWithOpenAI(apiKey, msg.imageDataUrl, msg.prompt)
            : await explainWithGemini(apiKey, msg.imageDataUrl, msg.prompt);

        sendResponse({ ok: true, answer, provider });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();

    return true;
  });
})();
