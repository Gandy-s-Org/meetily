import { describe, expect, test } from "bun:test";
import {
  AUTO_VALUE,
  LANGUAGE_OPTIONS,
  labelForCode,
  normaliseLanguageCode,
} from "../../src/lib/summary-languages";

describe("normaliseLanguageCode", () => {
  test("returns a supported code unchanged", () => {
    expect(normaliseLanguageCode("en")).toBe("en");
    expect(normaliseLanguageCode("zh-tw")).toBe("zh-tw");
  });

  test("lowercases the incoming locale before matching", () => {
    expect(normaliseLanguageCode("EN")).toBe("en");
    expect(normaliseLanguageCode("Zh-TW")).toBe("zh-tw");
  });

  test("strips BCP-47 regional tags down to a supported base code", () => {
    expect(normaliseLanguageCode("pt-BR")).toBe("pt");
    expect(normaliseLanguageCode("en_GB")).toBe("en"); // underscore is normalised to dash
    expect(normaliseLanguageCode("fr-CA")).toBe("fr");
  });

  test("returns null for unsupported languages", () => {
    expect(normaliseLanguageCode("xx")).toBeNull();
    expect(normaliseLanguageCode("en-GB-oxendict")).toBe("en"); // base still resolves
    expect(normaliseLanguageCode("klingon")).toBeNull();
  });

  test("returns null for empty or missing input", () => {
    expect(normaliseLanguageCode(null)).toBeNull();
    expect(normaliseLanguageCode(undefined)).toBeNull();
    expect(normaliseLanguageCode("")).toBeNull();
  });
});

describe("labelForCode", () => {
  test("returns the human label for a known code", () => {
    expect(labelForCode("en")).toBe("English");
    expect(labelForCode("zh-tw")).toBe("Traditional Chinese");
  });

  test("falls back to the raw code when it is unknown", () => {
    expect(labelForCode("xx")).toBe("xx");
  });
});

describe("module constants", () => {
  test("AUTO_VALUE is the reserved auto sentinel", () => {
    expect(AUTO_VALUE).toBe("__auto__");
  });

  test("every language option has a matching label round-trip", () => {
    for (const option of LANGUAGE_OPTIONS) {
      expect(labelForCode(option.code)).toBe(option.label);
    }
  });
});
