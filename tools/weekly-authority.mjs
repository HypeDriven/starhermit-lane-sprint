import { readFileSync, writeFileSync } from 'node:fs';

const rules = new URL('../src/rules.js', import.meta.url);
const authority = new URL('../score-script.js', import.meta.url);
const script = readFileSync(authority, 'utf8');
const source = readFileSync(rules, 'utf8').trimEnd().replace(/^export /gm, '');
const generated = script.replace(
	/(\/\/ WEEKLY RULES:BEGIN)\n[\s\S]*?(\/\/ WEEKLY RULES:END)/,
	(_, begin, end) => `${begin}\n\n${source}\n\n${end}`,
);
if (process.argv.includes('--check')) {
	if (script !== generated) throw new Error('Weekly authority rules differ from src/rules.js');
} else {
	writeFileSync(authority, generated);
}
