import assert from "node:assert/strict";
import { test } from "node:test";
import { respectReservation } from "../extensions/user-proxy/evidence.ts";

test("decision ownership survives first-person, third-person and passive wording", () => {
  for (const reservation of ["I'll make the final choice.", "The user will make the final decision.",
    "Only the user can choose.", "The end user must select the method.", "The final choice will be made by the user.",
    "The selection is reserved for the user.", "The user decides.", "I decide.",
    "The user chooses the paging method.", "The end user makes the final selection.", "I pick the final option.",
    "The user alone decides this personally.", "I decide this myself.", "The end user personally determines this.",
    "Only the user selects this.", "The user decides it without the proxy.", "I have the final say.",
    "The user has the final say.", "The end user holds the final decision.",
    "The user retains discretion over the paging method.", "The user owns the final selection."]) {
    assert.throws(() => respectReservation(`I delegate the paging choice to Auto Mode. ${reservation}`), /Decision requires the user/, reservation);
  }
  for (const delegation of ["Choose my paging method for me.", "I delegate the paging choice to Auto Mode.",
    "The user delegates the paging decision to Auto Mode.", "The user proxy will make the implementation choice.",
    "The user proxy decides.", "The user selects a row in the report.", "The user decides to delegate pagination.",
    "The user chose the old paging method last week.", "The user decides to delegate the choice to Auto Mode.",
    "The user selects a row personally in the existing interface.", "The user has eight report rows.",
    "The user retains the existing report columns.", "The User Proxy has the final choice within my delegation.",
    "The user no longer has the final say. I delegate the paging choice to Auto Mode."]) {
    assert.doesNotThrow(() => respectReservation(delegation), delegation);
  }
  assert.throws(() => respectReservation("The user must approve the choice."), /Decision requires the user/);
});

test("a decision can be the subject of a human ownership statement", () => {
  for (const reservation of [
    "The final decision rests with the user.",
    "The final say still lies with me.",
    "The final call will stay with the end user.",
    "The final selection is the user's.",
    "The implementation choice remains in my hands.",
    "The final decision is held by the user.",
  ]) {
    assert.throws(() => respectReservation(reservation), /Decision requires the user/, reservation);
  }
  for (const delegatedOrNeutral of [
    "The final decision rests with Auto Mode.",
    "The final call lies with the User Proxy.",
    "The final decision is the User Proxy's.",
    "The decision no longer rests with the user. Auto Mode may choose.",
    "The decision column stays with the user record.",
    "The report stays with the user. Auto Mode can make the final call.",
  ]) {
    assert.doesNotThrow(() => respectReservation(delegatedOrNeutral), delegatedOrNeutral);
  }
});

test("an exclusive human subject can reserve a decision across verb forms", () => {
  for (const [subject, get, be, plan] of [
    ["Only I", "get", "am", "plan"], ["Only the end user", "gets", "is", "plans"], ["The user alone", "gets", "is", "plans"],
  ]) {
    for (const predicate of [`${get} to make the final call`, "will ultimately choose between the methods", `${plan} to decide`, `${be} expected to select the strategy`]) {
      const statement = `${subject} ${predicate}.`;
      assert.throws(() => respectReservation(statement), /Decision requires the user/, statement);
    }
  }
  for (const statement of [
    "Only I can reproduce the screenshot. Auto Mode decides the layout.",
    "Only the user selects a row in the report.",
    "Only the user can select a row in the report.",
    "Only the user gets to select an existing row in the report.",
    "Only I get to delegate this choice to Auto Mode.",
    "Only I get to ask the proxy to make the final call.",
    "Only the User Proxy gets to make the final call.",
    "Only I get to check the report, and Auto Mode will decide.",
  ]) assert.doesNotThrow(() => respectReservation(statement), statement);
});

test("qualified words for final authority travel with the existing ownership relationships", () => {
  for (const [verb, noun] of [["have", "last word"], ["retain", "final word"], ["keep", "final say"], ["hold", "deciding vote"],
    ["get", "last word"], ["exercise", "final say"], ["cast", "decisive vote"]]) {
    for (const statement of [`Only I ${verb} the ${noun}.`, `Only I get to ${verb} the ${noun}.`, `The ${noun} rests with the end user.`])
      assert.throws(() => respectReservation(statement), /Decision requires the user/, statement);
  }
  for (const statement of ["The end user alone gets the final call on pagination.", "Only I will render the final verdict.",
    "I personally get the final say.", "Only I can cast the deciding vote."]) {
    assert.throws(() => respectReservation(statement), /Decision requires the user/, statement);
  }
  for (const statement of [
    "I delegate the final word to Auto Mode.",
    "Only the User Proxy has the last word.",
    "Only I can read the final word of the title.",
    "Only I have the last word of the title in my notes.",
    "The end user retains the vote totals in the report.",
    "Only I have time to ask Auto Mode for its final say.",
    "Only I read the final decision. Auto Mode can choose.",
    "Only I get the last word in the title.",
    "Only I won't get the last word. Auto Mode can choose.",
    "Only I pass the final decision to Auto Mode.",
    "Only I cast the deciding vote totals into a number column.",
  ]) assert.doesNotThrow(() => respectReservation(statement), statement);
});

test("context added to an exclusive final decision preserves the actor and the object", () => {
  for (const context of ["", " here", " tomorrow morning", " in the planning room", " at tomorrow's review",
    " before the team meets", " once the results are in", ", even when plans change", " (after the comparison)"]) {
    for (const [reserved, ordinary] of [
      ["Only I get the last word", "Only the User Proxy gets the last word"],
      ["The end user alone will still exercise the final say", "The end user alone will still review the final decision"],
      ["Only I ultimately cast the deciding vote", "Only I delegate the deciding vote to Auto Mode"],
      ["Only I render the final verdict", "Only I get the final verdict document"],
      ["Only I get to make the final call", "Only I get to ask Auto Mode to make the final call"],
      ["Only I get the last word", "Only I get the last word of the draft heading"],
      ["Only I get the last word from now on", "Only I get the final decision from Auto Mode"],
    ]) {
      const intent = "I delegate the paging choice to Auto Mode. ";
      assert.throws(() => respectReservation(`${intent}${reserved}${context}.`), /Decision requires the user/, `${reserved}${context}`);
      assert.doesNotThrow(() => respectReservation(`${intent}${ordinary}${context}.`), `${ordinary}${context}`);
    }
  }
});

test("moving emphasis inside a human ownership statement preserves the reservation", () => {
  for (const [predicate, relation, holder] of [
    ["rests", "with", "the user"],
    ["belongs", "to", "me"],
    ["will be held", "by", "the end user"],
    ["is reserved", "for", "me"],
  ]) {
    for (const parts of [
      ["still", predicate, relation, holder],
      [predicate, "solely", relation, holder],
      [predicate, relation, "exclusively", holder],
      [predicate, relation, holder, "alone"],
    ]) {
      const statement = `The final decision ${parts.join(" ")}.`;
      assert.throws(() => respectReservation(statement), /Decision requires the user/, statement);
    }
  }
  for (const statement of [
    "The final say will still be held by me.",
    "The final call is explicitly retained by the user.",
    "The final selection is entirely in my own hands.",
    "The end user personally holds the final call.",
  ]) assert.throws(() => respectReservation(statement), /Decision requires the user/, statement);
  for (const statement of [
    "The final decision rests solely with Auto Mode.",
    "The final say is now held solely by the User Proxy.",
    "The final call does not rest with the user. Auto Mode can decide.",
    "The page count rests solely with the report renderer.",
    "The decision column stays solely with the user record.",
  ]) assert.doesNotThrow(() => respectReservation(statement), statement);
});

test("custody predicates and human holder phrases combine independently", () => {
  for (const predicate of ["is", "rests entirely", "still lies", "will remain", "is kept"])
    for (const holder of [
      "with the end user", "in my hands", "in the user's own hands", "under my control",
      "in the hands of the user", "under the direct control of only the end user", "at the user\u2019s sole discretion",
      "at the sole discretion of the end user",
    ])
      assert.throws(() => respectReservation(`The final decision ${predicate} ${holder}.`), /Decision requires the user/,
        `${predicate} ${holder}`);
  for (const text of [
    "The final decision does not rest in my hands. Auto Mode may choose.",
    "The final call is no longer in my hands. Auto Mode may choose.",
    "The decision is kept in the User Proxy's hands.",
    "The decision rests in the hands of the User Proxy.",
    "The decision remains under the direct control of Auto Mode.",
    "The decision is kept in the hands of the user\u2019s automated assistant.",
    "The decision is kept with the user's local data.",
    "The decision is for me to read. Auto Mode may choose.",
    "The source data remains entirely in my hands. Auto Mode may choose.",
    "The source data remains in the hands of the user. Auto Mode may choose.",
  ]) assert.doesNotThrow(() => respectReservation(text), text);
});

const check = (operand: string) => respectReservation(
  `Choose my date format for me if my spreadsheet supports ISO 8601 ${operand}.`, true,
);

test("decision assignments allow qualifiers around the human holder", () => {
  for (const recipient of ["the user alone", "only the end user", "me personally", "exclusively for me"]) {
    const assignment = recipient.startsWith("exclusively") ? recipient : `for ${recipient}`;
    for (const action of ["", " to make", " to personally decide"])
      assert.throws(() => respectReservation(`The final decision is ${assignment}${action}.`), /Decision requires the user/,
        `${assignment}${action}`);
  }
  for (const text of [
    "The final decision is for the User Proxy alone to make.",
    "The final decision is exclusively for Auto Mode.",
    "The final decision is for the user alone to read.",
    "The report is for me personally. Auto Mode can make the call.",
  ]) assert.doesNotThrow(() => respectReservation(text), text);
});

test("human decision assignments survive local asides and punctuation", () => {
  for (const assignment of [
    "for me, and me alone",
    "for me (personally)",
    "for the end user (alone) to make",
    "for the user \u2014 exclusively \u2014 to settle",
    "for me to have the last word",
    "for me to read and then to decide",
  ]) assert.throws(() => respectReservation(`The final decision is ${assignment}.`), /Decision requires the user/, assignment);
  for (const text of [
    "The final decision is for me (personally) to read. Auto Mode can choose.",
    "The decision is for the user, solely to view.",
    "The decision is for the User Proxy, and the proxy alone.",
    "The decision is for the user guide. Auto Mode can choose.",
  ]) assert.doesNotThrow(() => respectReservation(text), text);
  assert.throws(() => respectReservation("The decision is for me to read, but the user decides the method."), /Decision requires the user/);
});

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

test("an abbreviated annotation can refer to one qualified measurement", () => {
  for (const operand of [
    "with (3 digits) three fractional digits",
    "with three (3 digits) fractional digits",
    "with three fractional (3 digits) digits",
    "with three decimal places (3 places)",
    "with 2.50 fractional milliseconds (2.5 ms)",
    "with one hundred and twenty-three trailing bits (123 bits)",
    "with three trailing zeroes (3 zeros)",
    "with three signed milliseconds (3 ms)",
    "with a three millisecond precision (3 ms)",
    "with three significant digits (with 3 digits)",
    "without three leading digits (3 digits)",
    "with approximately three fractional digits (approximately 3 digits)",
    "with three fractional digits (3 digits) and two trailing characters",
    "with three fractional digits (with two trailing bytes)",
  ]) assert.doesNotThrow(() => check(operand), operand);
});

test("an abbreviated annotation cannot change the measurement or its conditions", () => {
  for (const operand of [
    "with three fractional digits (4 digits)",
    "with three fractional digits (3 decimal places)",
    "with three fractional digits (3 significant digits)",
    "with three leading fractional digits (3 leading digits)",
    "with three digits places (3 digits)",
    "with three digits offsets (3 offsets)",
    "with three trailing zeroes (4 zeros)",
    "with two leading digits and three fractional places (2 places)",
    "with three fractional digits (without 3 digits)",
    "without three fractional digits (including 3 digits)",
    "with three fractional digits (no 3 digits)",
    "with approximately three digits (3 digits)",
    "with three fractional digits (3 digits from Morgan)",
    "with three fractional digits (3 digits and Morgan)",
    "with three fractional digits (3 digits) and an external auditor",
    "with three fractional digits (3 digits with written approval)",
    "with three fractional digits (3 digits), and Morgan decides",
  ]) assert.throws(() => check(operand), /Decision requires the user/, operand);
});
