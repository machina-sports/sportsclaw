// SPORTSCLAW_ANSWER_LINKS: hosts that deliver answers without links get a name-only citation rule.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { answerLinksAllowed, citationRule, CITATION_RULE, NO_LINK_CITATION_RULE } from "../dist/web-coverage.js";
import { WEB_SEARCH_DESCRIPTION, webSearchDescription } from "../dist/web-search.js";

describe("SPORTSCLAW_ANSWER_LINKS", () => {
  it("defaults to links on", () => {
    assert.equal(answerLinksAllowed({}), true);
    assert.equal(citationRule({}), CITATION_RULE);
    assert.equal(webSearchDescription(true), WEB_SEARCH_DESCRIPTION);
  });

  it("none credits web figures by name, with no link", () => {
    for (const value of ["none", "off", "false", "0", " NONE "]) {
      assert.equal(answerLinksAllowed({ SPORTSCLAW_ANSWER_LINKS: value }), false);
      assert.equal(citationRule({ SPORTSCLAW_ANSWER_LINKS: value }), NO_LINK_CITATION_RULE);
    }
    const description = webSearchDescription(false);
    assert.notEqual(description, WEB_SEARCH_DESCRIPTION);
    assert.match(description, /never a URL or link/);
    assert.doesNotMatch(description, /with its source link/);
  });
});
