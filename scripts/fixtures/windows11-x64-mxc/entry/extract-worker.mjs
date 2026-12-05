import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import ts from "typescript";

const [input, output] = process.argv.slice(2);
const file = ts.createSourceFile(input, readFileSync(input, "utf8"), ts.ScriptTarget.Latest, true);
const declaration = file.statements.filter(ts.isVariableStatement)
    .flatMap(statement => statement.declarationList.declarations)
    .find(variable => variable.name.getText(file) === "FILE_WORKER");
const initializer = declaration?.initializer;
assert.ok(initializer && ts.isTaggedTemplateExpression(initializer));
assert.equal(initializer.tag.getText(file), "String.raw");
assert.ok(ts.isNoSubstitutionTemplateLiteral(initializer.template));
writeFileSync(output, initializer.template.rawText ?? initializer.template.text);
