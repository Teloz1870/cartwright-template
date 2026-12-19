import { describe, it, expect } from "vitest";
import { scan, scanSource } from "../../../scripts/p2k-scan";

/**
 * Master Plan §4 Phase 7 — tests for the P2K (Prompt-to-Key) repository
 * scanner. The scanner itself runs as a script; this test invokes it as a
 * library so vitest can assert no findings exist in the current tree.
 *
 * If this test ever fails, READ THE OUTPUT CAREFULLY. The scanner has
 * found a file that imports both an LLM and a money-or-policy primitive.
 * Per Master Plan §4: "P2K = automatic block".
 */

describe("P2K scanner — current repo state", () => {
  it("returns zero findings on the current tree", () => {
    const findings = scan();
    if (findings.length > 0) {
      console.error("P2K findings:", JSON.stringify(findings, null, 2));
    }
    expect(findings).toEqual([]);
  });
});

/**
 * PAY-F1-a: the payment-provider contract is a money primitive. The pattern
 * pass strips string contents, so an import path alone used to reach no
 * pattern: a file that imported `@/lib/payments` (or `@/lib/stripe`) and only
 * called what it imported was not a money file to the scanner.
 */
describe("P2K scanner — payment imports", () => {
  const llm = 'const r = await generateText({ model, prompt });\n';

  const flagged = [
    'import { activeProvider } from "@/lib/payments";\nawait activeProvider();\n',
    "import type { RefundInput } from '@/lib/payments/types';\n",
    'export { stripeProvider } from "@/lib/payments/stripe/provider";\n',
    'const p = await import("@/lib/payments");\n',
    'const p = require("../lib/payments/index");\n',
    'import { createRefund } from "@/lib/stripe";\nawait createRefund(args);\n',
  ];
  for (const src of flagged) {
    it(`flags an LLM call beside: ${src.split("\n")[0]}`, () => {
      const { llmHits, moneyHits } = scanSource(llm + src);
      expect(llmHits).toContain("generateText(");
      expect(moneyHits.length).toBeGreaterThan(0);
    });
  }

  it("an import named only in a comment or in prose is not a money import", () => {
    const src = '// import { refund } from "@/lib/payments";\nconst s = "see lib/payments";\n';
    expect(scanSource(llm + src).moneyHits).toEqual([]);
  });

  it("a payments import without an LLM is not a finding", () => {
    const { llmHits, moneyHits } = scanSource('import { refOf } from "@/lib/payments";\n');
    expect(moneyHits).toContain("@/lib/payments");
    expect(llmHits).toEqual([]);
  });
});
