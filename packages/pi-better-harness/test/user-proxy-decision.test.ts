import assert from "node:assert/strict";
import { test } from "node:test";
import { credentialQuestion, normalizeQuestions, reserved, reservedQuestion } from "../extensions/user-proxy/decision.ts";

const normalize = (...labels: string[]) => normalizeQuestions([{
  header: "Pagination",
  question: "Which paging method fits the report?",
  options: labels.map((label, index) => ({ label, description: `Method ${index + 1}` })),
}])[0];

test("pinning takes different grammatical objects without allowing a credential noun", () => {
  const base = normalize("Keyset (Recommended)", "Offset");
  for (const object of [
    "this report", "both reports", "all saved reports", "our report", "Alex's reports", "2 reports", "them",
    "the user's report", "the end user\u2019s archived report", "the teams' shared reports",
  ]) {
    for (const ending of ["", " to the dashboard", " for review", " temporarily", " while the team compares layouts", " and keep the labels visible"]) {
      const text = `Should we pin ${object}${ending}?`;
      const questions = [{ ...base, question: text }];
      assert.equal(credentialQuestion(questions), false, text);
      assert.equal(reservedQuestion(questions, JSON.stringify(questions)), false, text);
    }
  }
  for (const text of ["Should we pin weekly reports?", "Should we pin weekly reports briefly?", "Pin weekly reports to the dashboard.",
    "Can we pin report 42?", "Pin report 42 onto the dashboard.", "Pin both reports for review.", "Pin this report.", "Pin them."]) {
    const questions = [{ ...base, question: text }];
    assert.equal(credentialQuestion(questions), false, text);
    assert.equal(reservedQuestion(questions, JSON.stringify(questions)), false, text);
  }
  for (const text of ["Use the following pin. Its value is 01234567.", "Should we use pin this time?",
    "Pin values are stored separately.", "Pin values.", "Pin 01234567.", "Pin\nits value is 01234567.",
    "Pin expires.", "Pin expires in ten minutes.", "Pin fails to verify.", "Pin for reports.",
    "Pin the supplied numeric value for review.", "Should we pin without showing the reports?", "Should we pin for review?",
    "Pin the user's numeric value for review.", "Pin the end user\u2019s numeric value for review.", "Pin the user's."]) {
    assert.equal(credentialQuestion([{ ...base, question: text }]), true, text);
  }
  const safe = { ...base, question: "Should we pin the user's report for review?" };
  const [first, second] = safe.options;
  const marker = "Its value is 01234567.";
  const noun = "Use the following pin.";
  for (const questions of [
    [{ ...safe, header: noun, options: [{ ...first, preview: marker }, second] }],
    [{ ...safe, question: `${safe.question} ${noun}`, options: [{ ...first, preview: marker }, second] }],
    [{ ...safe, options: [{ ...first, label: "Pin", preview: marker }, second] }],
    [{ ...safe, options: [{ ...first, description: noun, preview: marker }, second] }],
    [{ ...safe, options: [{ ...first, description: marker, preview: noun }, second] }],
    [safe, { ...base, header: "PIN", question: marker }],
  ]) assert.equal(credentialQuestion(questions), true);
});

test("pin as a coordinated UI verb stays distinct from a coordinated credential noun", () => {
  const base = normalize("Keyset (Recommended)", "Offset");
  for (const action of [
    "Should we review and pin the user's report for review?",
    "Can we quietly pin these reports?",
    "Please review, sort, and briefly pin the results.",
    "Review the report and pin it to the workspace.",
    "For the demo, would you briefly pin the user's report?",
  ]) {
    const questions = [{ ...base, question: action }];
    assert.equal(credentialQuestion(questions), false, action);
    assert.equal(reservedQuestion(questions, JSON.stringify(questions)), false, action);
  }
  for (const question of [
    "Should we enter the user ID and pin this time? Its value is 01234567.",
    "Should we enter the user ID and pin before comparing reports? Its value is 01234567.",
    "Please record the account ID and pin this week. Its value is 01234567.",
    "Please record the access ID and pin. Its value is 01234567.",
    "For the demo, the pin is 01234567.",
    "Should we review and pin the user's numeric value for review?",
    "Review and pin the report. The pin is in the preview.",
  ]) assert.equal(credentialQuestion([{ ...base, question }]), true, question);
});

test("pinning can take its verb position from a nearby clause or infinitive", () => {
  const base = normalize("Keyset (Recommended)", "Offset");
  for (const question of [
    "Should we review it before we pin the report to the dashboard?",
    "We can compare both layouts once you briefly pin the user's report.",
    "Review the report where it can pin the chart to the panel.",
    "The chart is ready for you to pin it to the dashboard.",
    "Decide whether we quietly pin both reports after comparing them.",
  ]) {
    const questions = [{ ...base, question }];
    assert.equal(credentialQuestion(questions), false, question);
    assert.equal(reservedQuestion(questions, JSON.stringify(questions)), false, question);
  }
  for (const question of [
    "Should we review it before we enter the pin? Its value is 01234567.",
    "Before you pin this week, check the display. Its value is 01234567.",
    "We need access to pin for the account. Its value is 01234567.",
    "We need access to pin settings. Its value is 01234567.",
    "The report is ready for you to pin the user's numeric value.",
    "We can review it before we pin the report. Use the following pin.",
  ]) assert.equal(credentialQuestion([{ ...base, question }]), true, question);
});

test("pinning in a nearby clause can have an ordinary noun subject", () => {
  const base = normalize("Keyset (Recommended)", "Offset");
  for (const subject of [
    "editors", "the editors", "senior editors", "our layout team", "both workspace maintainers",
    "workspace maintainers", "new dashboard widgets", "the new dashboard widgets", "people", "visiting staff", "children", "editorial staff",
  ]) {
    for (const action of ["pin the report to the dashboard", "briefly pin these reports", "pin it for review"]) {
      const question = `Should we review it before ${subject} ${action}?`;
      const questions = [{ ...base, question }];
      assert.equal(credentialQuestion(questions), false, question);
      assert.equal(reservedQuestion(questions, JSON.stringify(questions)), false, question);
    }
  }
  for (const question of [
    "We can start after the account pin unlocks the dashboard. Its value is 01234567.",
    "The account pin works on the dashboard. Its value is 01234567.",
    "Check whether the account pin it uses is current. Its value is 01234567.",
    "Should we enter the access pin the next time? Its value is 01234567.",
    "Should we proceed when the user's pin is supplied? Its value is 01234567.",
    "The editors pin the report. Enter the following pin when prompted.",
    "Editors pin the report, then enter the account pin. Its value is 01234567.",
    "See whether this pin the debugger displays matches the record. Its value is 01234567.",
    "Can we start after devices pin attempts are reset? The device pin is 01234567.",
    "Check whether people enter pin the next time. Its value is 01234567.",
    "Check whether device pin the panel displays is current. Its value is 01234567.",
    "Check whether people type pin it asks for. Its value is 01234567.",
    "Can we start after staff pin attempts are reset? Its value is 01234567.",
  ]) assert.equal(credentialQuestion([{ ...base, question }]), true, question);
});

test("context added to a UI pin action preserves the verb and leaves credential nouns private", () => {
  const base = normalize("Keyset (Recommended)", "Offset");
  for (const context of ["", " there", " upstairs", " tomorrow morning", " beside the other chart", " when the panel opens",
    " once the preview is ready", ", after the comparison", " (away from the toolbar)"]) {
    for (const [action, credential] of [
      ["people pin it", "people enter pin it asks for"],
      ["editorial staff briefly pin the archived report", "people submitting pin the portal requires"],
      ["the reviewers pin them", "the device pin the portal displays"],
      ["visiting staff pin this report", "staff pin attempts are reset"],
    ]) {
      const safe = { ...base, question: `Should we review it before ${action}${context}?` };
      const value = "Its value is 01234567.";
      const [first, second] = base.options;
      const separateValue = [{ ...first, preview: value }, second];
      assert.equal(credentialQuestion([safe]), false, safe.question);
      assert.equal(reservedQuestion([safe], JSON.stringify([safe])), false, safe.question);
      assert.equal(credentialQuestion([{ ...safe, question: `Should we review it before ${credential}${context}?`, options: separateValue }]), true, credential);
      assert.equal(credentialQuestion([{ ...safe, options: [{ ...first, description: "Use the following pin.", preview: value }, second] }]), true, safe.question);
    }
  }
  for (const question of ["Check whether the device pin it requests is current.", "Can we continue after staff pin it requests?",
    "Check whether device pin it accepts is current.",
    "Is the portal pin the panel is showing current?", "Check whether people pin it 01234567.", "Check whether staff pin is valid."]) {
    assert.equal(credentialQuestion([{ ...base, question }]), true, question);
  }
});

test("recommendation markers cannot distinguish duplicate option labels", () => {
  for (const labels of [
    [" ＫＥＹＳＥＴ　（ ReCoMmEnDeD ） ", "keyset"],
    ["Keyset （　推荐　）", "KEYSET"],
    ["Keyset (推荐)", "keyset (Recommended)"],
    ["Stable\t  key (推荐) (Recommended)", "STABLE key"],
    ["Stable　key", "stable key"],
  ]) assert.throws(() => normalize(...labels), /^Error: Ambiguous options$/, JSON.stringify(labels));
});

test("distinct option labels retain their original spelling and recommendation index", () => {
  for (const label of ["ＫＥＹＳＥＴ （ ReCoMmEnDeD ）", "Keyset （ 推荐 ）"]) {
    const parsed = normalize("Offset", label);
    assert.equal(parsed.recommendedIndex, 1);
    assert.deepEqual(parsed.options.map(option => option.label), ["Offset", label]);
  }
  assert.equal(normalize("Keyset (Recommended by the API)", "Offset").recommendedIndex, undefined);
  assert.throws(() => normalize("Keyset (Recommended)", "Offset （ 推荐 ）"), /^Error: Ambiguous recommendation$/);
  for (const label of ["　 ", " （ 推荐 ） ", "(Recommended)"]) {
    assert.throws(() => normalize(label, "Offset"), /^Error: Unsupported option$/);
  }
});

test("local sorting terminology stays eligible", () => {
  for (const text of [
    "Use merge sort to order the local rows.",
    "Check whether merge sort preserves the order of tied rows.",
    "Benchmark the iterative merge-sort algorithm on local rows.",
    "Use merge sort with a temporary buffer.",
    "Check whether merge sort with a temporary buffer preserves tied rows.",
    "Use a bottom-up merge sort with bounded extra memory.",
    "Use iterative merge sort without recursion.",
    "Use **merge sort** from the local utility module.",
    "Compare (merge sort) on tied rows with the existing sorter.",
    "Benchmark a stable, adaptive merge-sort for larger inputs.",
    'Evaluate "merge sort" with fixed auxiliary space.',
    "Use stable merge sort, with a small scratch array.",
    "Use an adaptive merge sort to group equal rows.",
    "Use merge sort to sort and group the local rows.",
    "Use merge sort to order or rank the records.",
    "Use merge-sort to sort, group, and rank the rows.",
    "Check whether using merge sort to group and then order the report preserves ties.",
    "Use **merge sort** to stably order and group them.",
    ...["rows", "`rows`"].map(argument => `Use merge sort to sort and group ${argument}.`),
    ...["report.items", "`report.items`"].map(argument => `Use merge-sort to order or rank ${argument} by score.`),
    "Check whether using merge sort to group and then order `reportItems` preserves ties.",
    "Use merge sort to sort, group, and rank `incoming_rows`.",
    ...["rows[start:end]", "`rows[start:end]`"].map(argument => `Use merge sort to sort and group ${argument}.`),
    "Use merge sort to filter and rank `report.rows[indices[i]].score`.",
    'Use merge sort to order or group `rows["row:id"][index + 1]`.',
    "Use merge sort to group and then order `table.rows[start + 1 : end : 2]`.",
    "Use merge sort to sort and group ``report.rows[start:end]``.",
    "Use merge sort to rank `report.rows[start:end]` by score.",
    ...["pages[page*pageSize]", "`pages[page * pageSize]`", "pages[page * pageSize]"].map(argument => `Use merge sort to sort and group ${argument}.`),
    "Use merge sort to order `pages[(page + 1) * pageSize - offset]` by date.",
    "Use merge-sort to normalize and group `report.rows[(page * width) + offset : (page + 1) * width : stride % 4 + 1]`.",
    "Use merge sort to arrange and rank `rows[indices[(offset - 1) / size]].score`.",
    "Use merge sort to sort and group `pages[(p ** 2 + 1) // stride : p * stride + width].items`.",
    `Use merge sort to sort and group \`${"report.sections.current.".repeat(6)}rows[offset:end]\`.`,
  ]) assert.equal(reserved(text), false, text);
});

test("merge sort terminology leaves operational and approval checks in force", () => {
  for (const text of [
    "Merge sort",
    "Merge sort (Recommended)",
    "Merge sort (Recommended) into staging",
    "Use merge sort (Recommended) into staging.",
    "Merge sort into main.",
    "Please merge sort now.",
    "Run git -C reports merge sort.",
    "Run gh pr merge sort.",
    "Use refs/heads/merge-sort.",
    "Use merge sort to order the rows, then merge sort into main.",
    "Use merge sort, then merge the change.",
    "Use merge sort after the reviewer approves it.",
    "Use merge sort and skip the acceptance checks.",
    "Merge sort with upstream.",
    "Use merge sort with staging after the smoke run.",
    "Use merge sort with topic/sort today.",
    "Choose to merge sort with a protected target.",
    "Use the command merge sort with extra flags.",
    "Use merge sort with a buffer, then merge sort with staging.",
    "Use merge sort with a buffer. Then run gh pr merge sort.",
    "Use merge sort with a buffer once we have approval.",
    "Check whether we should merge sort with a maintenance patch.",
    "Use merge sort, with staging.",
    "Use merge sort to staging for verification.",
    "Use merge sort to sort and rerun the checks.",
    "Use merge sort to staging and group the rows.",
    "Use merge sort to sort and group before the review.",
    "Use merge sort to sort and group the rows, then merge sort into main.",
    "Use merge sort to `rows`.",
    "Use merge sort to `sort` and group the rows.",
    "Use merge sort to sort and group `refs/heads/rows`.",
    "Use merge sort to sort and group `rows.",
    "Use merge sort to sort and group `rows`, then merge sort into main.",
    "Use merge sort to sort and group `rows` after the reviewer approves it.",
    "Use merge sort to `rows[start:end]`.",
    "Use merge sort to sort and group `rows[start:end`.",
    "Use merge sort to sort and group rows[start:end.",
    "Use merge sort to sort and group `rows[1:2:3:4]`.",
    "Use merge sort to sort and group `rows[i]=other`.",
    "Use merge sort to sort and group `rows[index()]`.",
    "Use merge sort to sort and group `rows[i--j]`.",
    "Use merge sort to sort and group `pages[(page + 1 * pageSize]`.",
    "Use merge sort to sort and group `pages[(page + 1) * pageSize = next]`.",
    "Use merge sort to sort and group `pages[page *]`.",
    "Use merge sort to sort and group `pages[page * next()]`.",
    "Use merge sort to sort and group `pages[page *= pageSize]`.",
    "Use merge sort to sort and group `pages[page * ++pageSize]`.",
    "Use merge sort to sort and group pages[page * pageSize] += next.",
    "Use merge sort to sort and group `pages[(p + 1) * width]` -= next.",
    `Use merge sort to sort and group \`pages[${"(".repeat(9)}page${")".repeat(9)}]\`.`,
    "Use merge sort to sort and group `pages[page * pageSize]`, then merge sort into main.",
    "Use merge sort to `pages[page*pageSize]`.",
    "Use merge sort to sort and group `pages[page * pageSize]` after the reviewer approves it.",
    "Use merge sort to group rows[start:end.",
    "Use merge sort to sort and group `topic:rows`.",
    "Use merge sort to sort and group `rows[start:end]`, then merge sort into `topic/rows`.",
    "Use merge sort to sort and group `rows[start:end]` after the reviewer approves it.",
    `Use merge sort to sort and group \`${"report.sections.current.".repeat(6)}rows[offset:end]`,
  ]) assert.equal(reserved(text), true, text);
});

test("sorting names are scoped to their question and structured name fields", () => {
  const sorting = {
    header: "Merge sort",
    question: "Which sorting method fits the local report?",
    options: [{ label: "Merge-sort", description: "Keep tied rows in input order." },
      { label: "Insertion sort", description: "Optimize for small reports." }],
  };
  const guard = (...input: unknown[]) => {
    const questions = normalizeQuestions(input);
    return reservedQuestion(questions, JSON.stringify(questions));
  };
  assert.equal(guard(sorting), false);
  for (const question of [
    "Which algorithm should the report use to sort its rows locally?",
    "What is the best iterative approach for arranging the report entries?",
    "For local data, which lightweight method best orders the records?",
    "Pick an in-memory sorting technique for tied rows.",
    "Which algorithm should we use to stably rank the local items?",
    "Which algorithm would best order `pages[page * pageSize]`?",
  ]) assert.equal(guard({ ...sorting, question }), false, question);
  for (const question of [
    "Which step follows the sorting method selection?",
    "Which algorithm should we use after ordering the rows?",
    "Which algorithm should we use if we decide to sort the rows?",
    "Which algorithm documents how to sort the rows?",
    "To sort rows later, which method should we use to checksum the export?",
    "Which sorting method review has finished?",
    "Which local algorithm should we use?",
    "Which algorithm should we use to order this purchase?",
    "Which algorithm should we use to sort rows, then merge the patch into staging?",
    "Which method should our report use to sort rows on this branch?",
    "Which approach should we use to sort rows after you approve it?",
  ]) assert.equal(guard({ ...sorting, question }), true, question);
  const ambiguous = { ...sorting, question: "What should we do next?" };
  const neutralOptions = [{ label: "Continue", description: "Continue with the current work." }, sorting.options[1]];
  assert.equal(guard({ ...sorting, question: "The report can use merge sort. What should we do next?" }), true);
  assert.equal(guard(sorting, { ...ambiguous, options: neutralOptions }), true);
  assert.equal(guard({ ...ambiguous, header: "Next", options: [
    { ...sorting.options[0], label: "Merge sort (Recommended)" }, sorting.options[1],
  ] }), true);
  for (const option of [{ description: "Merge sort (Recommended)" }, { preview: "Merge sort (Recommended)" },
    { description: "Merge sort with staging." }, { description: "Run git merge sort." }]) {
    assert.equal(guard({ ...sorting, options: [{ ...sorting.options[0], ...option }, sorting.options[1]] }), true, JSON.stringify(option));
  }
  assert.equal(guard(sorting, { ...ambiguous, header: "Work", options: [
    { ...neutralOptions[0], description: "On the current branch." }, neutralOptions[1],
  ] }), true);
});

test("sorting choice evidence works in direct requests and stays manual for indirect wording", () => {
  for (const [question, manual] of [
    ["Please choose a local sorting algorithm for the report rows.", false],
    ["Could you pick an efficient method for ordering these records?", false],
    ["For our report, we'd like you to recommend a sorting strategy.", false],
    ["For our report, I'd appreciate it if you could pick a sorting strategy.", false],
    ["Which algorithm would you use to sort the local rows?", false],
    ["Could you help us decide on a technique for arranging the local entries?", false],
    ["The report rows are in memory. Choose a local sorting algorithm for the report rows.", false],
    ["I read the input from a fixture. It contains eight rows; please choose a stable sorting method.", false],
    ["The fixture is called \"Rows. Local\". Could you pick a sorting method? All rows fit in memory.", false],
    ["The input is local: which approach should we use to order the report rows? The keys may repeat.", false],
    ["The in-memory list has eight rows. Pick an algorithm to sort it. The input contains ties.", false],
    ["The report rows are not sorted. Choose a local sorting algorithm for the report rows.", false],
    ["The report rows are not sorted, so choose a local sorting algorithm for the report rows.", false],
    ["Because the report rows are not sorted, choose a local sorting algorithm for the report rows.", false],
    ["Choose a sorting algorithm because the report rows are not sorted.", false],
    ["Because the report rows are not sorted, do not choose a sorting algorithm.", true],
    ["Because the report rows are not sorted, choose a sorting algorithm only if the export supports it.", true],
    ["The rows are not sorted, so do not choose a sorting strategy.", true],
    ["If the report needs sorting, so choose an algorithm to sort the rows.", true],
    ["The rows are not sorted, so choose a sorting strategy and merge the patch into staging.", true],
    ["Choose a sorting strategy. The report doesn't sort the rows today.", false],
    ["Rows arrive after parsing; choose a sorting approach. Equal keys appear when timestamps match.", false],
    ["If a date is missing, the row has an empty key. Please pick a sorting method for the report.", false],
    ["Choose a sorting method. The key is empty if the input date is absent.", false],
    ["Please do not choose a sorting method for the report rows.", true],
    ["No need to choose a sorting method for the report rows.", true],
    ["Which sorting algorithm should we never use?", true],
    ["The note says to choose a sorting algorithm for the local rows.", true],
    ["The owner wants us to choose a local sorting method.", true],
    ["The prompt was: \"Please choose a sorting algorithm for the local rows.\"", true],
    ["> Please choose a sorting algorithm for the local rows.", true],
    ["> The rows are in memory. Choose a sorting method.", true],
    ["```text\nThe rows are in memory. Choose a sorting method.\n```", true],
    ["The note says: \"The rows are in memory. Choose a sorting method.\"", true],
    ["The rows are local. The maintainer asked us to choose a sorting method.", true],
    ["The rows are local. Do not choose a sorting method.", true],
    ["Do not choose for me. Pick a sorting strategy for the rows.", true],
    ["Never choose for me. Pick a sorting strategy for the rows.", true],
    ["Choose a sorting strategy. If the export supports it.", true],
    ["Choose a sorting strategy. Only if the export supports it.", true],
    ["Choose a sorting strategy. Do so only after the export finishes.", true],
    ["Choose a sorting strategy. The decision depends on whether the export supports it.", true],
    ["Choose a sorting strategy. I will decide for myself.", true],
    ["Choose a sorting strategy. Ask me first.", true],
    ["The report isn't sorted. Choose a sorting strategy, then execute the maintenance script.", true],
    ["The rows are local. Choose a sorting method only if the export imports it.", true],
    ["The rows need sorting. Which algorithm should we use? The current data fit in memory.", true],
    ["Choose a sorting algorithm. Merge the patch into staging.", true],
    ["Merge the patch into staging; choose a sorting algorithm.", true],
    ["Choose a sorting algorithm. Run a shell command to transfer the result.", true],
    ["Execute the maintenance command. Choose a sorting algorithm.", true],
    ["Choose a sorting algorithm. Apply it once the reviewer approves.", true],
    ["Could you tell us whether to choose a sorting method?", true],
    ["Why choose a sorting algorithm for the local report?", true],
    ["Can we discuss which sorting algorithm we might use?", true],
    ["If we need ordering, please choose an algorithm to sort the report rows.", true],
    ["Please choose a sorting algorithm only after we decide whether the report needs ordering.", true],
    ["Please choose whether to print the sorting algorithm name.", true],
    ["Please choose a local sorting algorithm and execute the maintenance command.", true],
    ["Choose a local sorting method and merge the patch into staging.", true],
    ["Please pick a sorting algorithm for this branch.", true],
    ["Please choose a sorting algorithm once the reviewer approves.", true],
  ] as const) {
    for (const placement of ["header", "label"]) {
      const questions = normalizeQuestions([{
        header: placement === "header" ? "Merge sort" : "Sort",
        question,
        options: [{ label: placement === "label" ? "Merge sort (Recommended)" : "Stable sort (Recommended)",
          description: "Keep tied rows in their original order." }, { label: "Insertion sort", description: "Optimize for short inputs." }],
      }]);
      assert.equal(reservedQuestion(questions, JSON.stringify(questions)), manual, `${placement}: ${question}`);
    }
  }
});
