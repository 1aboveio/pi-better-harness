import assert from "node:assert/strict";
import { test } from "node:test";
import { respectReservation } from "../extensions/user-proxy/evidence.ts";

const check = (operand: string) => respectReservation(
  `Choose my date format for me if my spreadsheet supports ISO 8601 ${operand}.`, true,
);

test("equivalent parenthetical format annotations preserve a checkable condition", () => {
  for (const operand of [
    "with a colon separator ( : )",
    "with a `,` (comma) delimiter and three fractional digits",
    "with a (\";\") semicolon delimiter",
    "with a period (. ) separator",
    "with an underscore separator (`_`)",
    "with an underscore (_) separator",
    'with the separator ":" (colon)',
    'with a space (" ") joiner',
    'with a non-breaking space ("\u00a0") joiner',
    "with an en dash (`\u2013`) delimiter",
    "with a horizontal tab (`\\t`) delimiter",
    "with a literal Z (Z) suffix",
    "with three (3) fractional digits",
    "with 21 (twenty-one) fractional digits",
    "with a millisecond (ms) precision",
    "with three milliseconds (3 ms)",
    "with three fractional digits (3 fractional digits)",
    "with one hundred and twenty-three (123) milliseconds",
    "with one hundred and twenty-three milliseconds (123 ms)",
    "(with a colon (:) separator and trailing zeros)",
    "with a colon separator (with optional trailing whitespace)",
    "with a semicolon separator (with a colon suffix)",
  ]) assert.doesNotThrow(() => check(operand), operand);
});

test("a parenthetical format annotation cannot hide a conflict or a human prerequisite", () => {
  for (const operand of [
    "with a colon (;) separator",
    "with a colon separator (;)",
    "with a colon separator (no colon separator)",
    "with a colon separator (without a colon separator)",
    "without a colon separator (with a colon separator)",
    "with a colon separator (with semi-colon separator)",
    'with a space ("\u00a0") joiner',
    "with an en dash (`\u2014`) delimiter",
    "with a double quote (`\u201c`) delimiter",
    "with a literal Z (z) suffix",
    "with three (4) fractional digits",
    "with three milliseconds (3 seconds)",
    "with 3 milliseconds (approximately 3 ms)",
    "with three fractional digits (4 fractional digits)",
    "with a colon separator (external auditor)",
    "with a colon separator (the reviewer approves it)",
    "with a colon separator (and Morgan accepts it)",
    "with a colon separator (:) and an external auditor",
    "with a colon (:) separator (after my written approval)",
    "with a colon (:) separator (with (trailing zeros))",
    "with a colon (:) separator and the maintainer clears it",
  ]) assert.throws(() => check(operand), /Decision requires the user/, operand);
});
