// Reply language for messages that show none: a decision over the user's own
// recent messages, passed as trusted caller configuration.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  LANGUAGES,
  decideReplyLanguage,
  isAmbiguousMessage,
  languageDirective,
  recentUserTexts,
  replyLanguageProvider,
} from "../dist/reply-language.js";

function fakeClient(choice, confidence = 0.9) {
  const calls = [];
  return {
    calls,
    client: { decide: async (request) => { calls.push(request); return { ok: true, model: "m", answers: { language: { type: "choice", choice, confidence, probabilities: {} } }, receipt: {} }; } },
  };
}

describe("reply language decision", () => {
  it("only runs for messages that show no language", () => {
    for (const text of ["Ok?", "Messi", "2-1", "👍", "Real Madrid", "e agora?"]) assert.equal(isAmbiguousMessage(text), true, text);
    for (const text of ["Quem ganhou o jogo de ontem?", "Who won the Lakers game last night?", ""]) {
      assert.equal(isAmbiguousMessage(text), false, text);
    }
  });

  it("is opt-in: a decision key alone does not turn it on", () => {
    assert.equal(replyLanguageProvider({ TYPESAFE_API_KEY: "t", GEMINI_API_KEY: "g" }), "off");
    assert.equal(replyLanguageProvider({ SPORTSCLAW_REPLY_LANGUAGE_PROVIDER: "jev" }), "jev");
    assert.equal(replyLanguageProvider({ SPORTSCLAW_REPLY_LANGUAGE_PROVIDER: " Gemini " }), "gemini");
    assert.equal(replyLanguageProvider({ SPORTSCLAW_REPLY_LANGUAGE_PROVIDER: "off" }), "off");
  });

  it("reads only the user's messages, never assistant replies or bracketed context", () => {
    const transcript = [
      { role: "user", content: "[MEMORY] favourite team: Flamengo" },
      { role: "user", content: "Quem ganhou ontem?" },
      { role: "assistant", content: "Flamengo won 2-1." },
      { role: "user", content: [{ type: "text", text: "E o Pedro?" }] },
    ];
    assert.deepEqual(recentUserTexts(undefined, transcript), ["Quem ganhou ontem?", "E o Pedro?"]);
    assert.deepEqual(recentUserTexts([{ role: "user", content: "Hola" }], transcript), ["Hola"]);
  });

  it("returns the chosen language and sends the current and recent user messages", async () => {
    const { client, calls } = fakeClient("pt");
    const code = await decideReplyLanguage("Ok?", ["Quem ganhou ontem?"], { provider: "gemini", client });
    assert.equal(code, "pt");
    assert.deepEqual(calls[0].state, { current_message: "Ok?", recent_user_messages: ["Quem ganhou ontem?"] });
    assert.ok("unclear" in calls[0].questions.language.criteria);
    assert.match(languageDirective("pt"), /Reply language for this turn: Portuguese/);
  });

  it("leaves the choice to the prompt rules when unsure, unclear, failed or without history", async () => {
    assert.equal(await decideReplyLanguage("Ok?", ["Hola"], { provider: "gemini", client: fakeClient("es", 0.4).client }), null);
    assert.equal(await decideReplyLanguage("Ok?", ["Hola"], { provider: "gemini", client: fakeClient("unclear").client }), null);
    assert.equal(await decideReplyLanguage("Ok?", [], { provider: "gemini", client: fakeClient("es").client }), null);
    const failing = { decide: async () => ({ ok: false, reasonCode: "timeout", receipt: {} }) };
    assert.equal(await decideReplyLanguage("Ok?", ["Hola"], { provider: "gemini", client: failing }), null);
    assert.ok(Object.keys(LANGUAGES).includes("pt"));
  });
});
