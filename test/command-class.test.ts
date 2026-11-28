import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyCommand } from '../src/engine/command-class.ts'

const SECRET = 'SENTINEL-PRIVATE'

function cls(command: string): string {
	return classifyCommand(command).cls
}

test('cd, export, assignments and loops are skipped to reach the first real program', () => {
	assert.equal(cls('cd /work/repo && git status'), 'git status')
	assert.equal(cls('export A=1; B=2 bun test'), 'bun test')
	assert.equal(cls('for f in a b; do sed -n 1p $f; done'), 'sed')
	assert.equal(cls('while read x; do grep -c y z; done'), 'grep')
	assert.equal(cls('if [ -f x ]; then npm install; fi'), 'npm install')
	assert.equal(cls('env FOO=1 timeout 30 python3 -c "print(1)"'), 'python3')
})

test('browser programs are one class, also through npx and node', () => {
	assert.equal(cls('ego-browser open page'), 'browser')
	assert.equal(cls('agent-browser click'), 'browser')
	assert.equal(cls('playwright test'), 'browser')
	assert.equal(cls('npx playwright test'), 'browser')
	assert.equal(cls('node playwright.js'), 'node')
})

test('git, gh, orca and runners keep their verbs in the class', () => {
	assert.equal(cls('git -C /somewhere diff --stat'), 'git diff')
	assert.equal(cls('gh pr view 12 --json state'), 'gh pr')
	assert.equal(cls('orca terminal send'), 'orca terminal')
	assert.equal(cls('bun run typecheck'), 'bun test')
	assert.equal(cls('npm run build'), 'npm build')
	assert.equal(cls('npx tsc --noEmit'), 'npm test')
	assert.equal(cls('npx prettier --write x'), 'npx')
	assert.equal(cls('python3.12 x.py'), 'python3')
	assert.equal(cls('./scripts/deploy.sh --prod'), 'script')
})

test('a command with nothing to classify is other, and a sh -c wrapper is looked through', () => {
	assert.equal(cls(''), 'other')
	assert.equal(cls('export A=1'), 'other')
	assert.equal(cls('$(foo)'), 'other')
	assert.equal(cls("bash -lc 'cd x && git log -n 3'"), 'git log')
	assert.equal(cls('/bin/zsh -lc "rg needle src"'), 'rg')
})

test('chain is && , || , ; or | outside quotes and heredocs', () => {
	assert.equal(classifyCommand('git status').chain, false)
	assert.equal(classifyCommand('cd x && git status').chain, true)
	assert.equal(classifyCommand('a || b').chain, true)
	assert.equal(classifyCommand('a; b').chain, true)
	assert.equal(classifyCommand('ls | wc -l').chain, true)
	assert.equal(classifyCommand('echo "a && b; c | d"').chain, false)
	assert.equal(classifyCommand("git commit -m 'x; y'").chain, false)
	assert.equal(classifyCommand('cat <<EOF\na && b; c | d\nEOF').chain, false)
	assert.equal(classifyCommand('cmd 2>&1').chain, false)
})

test('shape keeps program, subcommand and flag names only', () => {
	assert.equal(classifyCommand('git diff --stat -- src/a.ts').shape, 'git diff --stat')
	assert.equal(classifyCommand('bun run typecheck').shape, 'bun run typecheck')
	assert.equal(classifyCommand('bun test -t').shape, 'bun test -t')
	assert.equal(classifyCommand('npm install left-pad').shape, 'npm install')
	assert.equal(classifyCommand('gh pr view 12 --json state').shape, 'gh pr view --json')
	assert.equal(classifyCommand('sed -n 1,5p file').shape, 'sed -n')
	assert.equal(classifyCommand('').shape, null)
})

test(`${SECRET}: no path, argument, script name, package name, flag value or quoted text reaches cls or shape`, () => {
	const commands = [
		`cat /Users/${SECRET}/notes.md`,
		`git commit -m "${SECRET}"`,
		`git commit -m ${SECRET}`,
		`curl --header=${SECRET} https://${SECRET}.example/x`,
		`mysql -p${SECRET}`,
		`npm run ${SECRET}-script`,
		`npx ${SECRET}-package --yes`,
		`make ${SECRET}-target`,
		`echo ${SECRET}`,
		`cd /${SECRET} && bun test ${SECRET}`,
		`python3 - <<EOF\nprint("${SECRET}")\nEOF`,
		`bash -c "git log --author=${SECRET}"`,
		`foo --token=${SECRET} -p${SECRET}`,
		`FOO=${SECRET} node ${SECRET}.js`,
		`OUT=$(cat /tmp/${SECRET}) && wc -c`,
		`X=$(cat /etc/${SECRET}-hosts)`,
		`arr=(${SECRET} ${SECRET}-two)`,
		`TOKEN=$(security find-generic-password -s ${SECRET}) npm test`,
		`case "$1" in\n  ${SECRET}) deploy;;\nesac`,
		`$${SECRET.replaceAll('-', '_')} foo`,
		`tool --${SECRET.toUpperCase()} --sk-live-ABCDEF1234567890`,
	]
	for (const command of commands) {
		const { cls: klass, shape } = classifyCommand(command)
		assert.ok(!klass.includes(SECRET) && !klass.toLowerCase().includes(SECRET.toLowerCase()), `cls leaked for ${command}`)
		assert.ok(!(shape ?? '').toLowerCase().includes(SECRET.toLowerCase()), `shape leaked for ${command}`)
		assert.ok(!(shape ?? '').includes('/'), `shape has a path for ${command}`)
	}
})

test('a program named like an Object.prototype member does not throw', () => {
	for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
		assert.doesNotThrow(() => classifyCommand(`${name} --help`))
		assert.equal(cls(`${name} --help`), name === '__proto__' ? 'other' : name.toLowerCase())
	}
})

test('only known verbs reach the class and the shape; a positional word never does', () => {
	assert.deepEqual(classifyCommand('git --git-dir private-repo status'), { cls: 'git status', chain: false, shape: 'git status' })
	assert.deepEqual(classifyCommand('git private-repo status --short'), { cls: 'git', chain: false, shape: 'git --short' })
	assert.deepEqual(classifyCommand('gh browse private-docs'), { cls: 'gh browse', chain: false, shape: 'gh browse' })
	assert.deepEqual(classifyCommand('gh pr private-thing'), { cls: 'gh pr', chain: false, shape: 'gh pr' })
	assert.deepEqual(classifyCommand('docker run private-image --rm'), { cls: 'docker', chain: false, shape: 'docker run --rm' })
	assert.deepEqual(classifyCommand('make private-target'), { cls: 'make', chain: false, shape: 'make' })
})

test('values glued to a flag and words after -- stay out of the shape', () => {
	assert.equal(classifyCommand('mysql -pxy').shape, 'mysql')
	assert.equal(classifyCommand('touch -- --private-note').shape, 'touch')
	assert.equal(classifyCommand('rg -n --glob "*.ts" needle').shape, 'rg -n --glob')
})

test('a heredoc delimiter with a hyphen still hides its body', () => {
	const result = classifyCommand("true <<'END-OF-DOC'\nprivate-note arg | more\nEND-OF-DOC\ngit status")
	assert.deepEqual(result, { cls: 'git status', chain: false, shape: 'git status' })
})

test('a package name next to a browser tool is not promoted to the shape', () => {
	assert.deepEqual(classifyCommand('npx private-package playwright'), { cls: 'npx', chain: false, shape: 'npx' })
	assert.deepEqual(classifyCommand('npx -y playwright test'), { cls: 'browser', chain: false, shape: 'npx playwright -y' })
	assert.deepEqual(classifyCommand('ego-browser open page'), { cls: 'browser', chain: false, shape: 'ego-browser' })
})

test('a quoted program still runs, and an escaped operator is not an operator', () => {
	assert.equal(cls('"/usr/bin/git" status'), 'git status')
	assert.equal(classifyCommand('echo a\\|b').chain, false)
	assert.equal(classifyCommand('git status \\\n  --short').shape, 'git status --short')
})

test('substitutions, array literals and case patterns hold no command of the line', () => {
	assert.deepEqual(classifyCommand('OUT=$(cat /tmp/x) && wc -c'), { cls: 'wc', chain: true, shape: 'wc -c' })
	assert.equal(cls('ROOT=$(git rev-parse --show-toplevel) && npm test'), 'npm test')
	assert.equal(cls('TOKEN=$(security find-generic-password -w) npm test'), 'npm test')
	assert.equal(cls('arr=(alpha bravo)'), 'other')
	assert.equal(cls('case "$1" in\n  build) make;;\nesac'), 'make')
	assert.equal(cls('$TOOL foo'), 'other')
	assert.equal(cls('diff <(sort a) <(sort b)'), 'diff')
})

test('builtins, comments, redirections and prefix flags are skipped to the real command', () => {
	const cases: readonly (readonly [string, string])[] = [
		['[ -f x ] && npm test', 'npm test'],
		['[[ -n $x ]] && make', 'make'],
		['. ./env.sh && npm test', 'npm test'],
		['! git diff --quiet', 'git diff'],
		[': > f && ls', 'ls'],
		['# note\nls -la', 'ls'],
		['exec 3>&1; ls', 'ls'],
		['\\git status', 'git status'],
		['sudo -u root git status', 'git status'],
		['nice -n 10 bun test', 'bun test'],
		['xargs -I{} rg needle', 'rg'],
		['timeout -s KILL 30 bun test', 'bun test'],
		['command -v git', 'command'],
		['>out.txt echo hi', 'echo'],
	]
	for (const [command, expected] of cases) assert.equal(cls(command), expected, command)
})

test('a long flag is lowercase words with hyphens; anything else is dropped from the shape', () => {
	assert.equal(classifyCommand('mytool --SENTINEL-PRIVATE --sk-live-ABCDEF1234567890 --dry-run').shape, 'mytool --dry-run')
	assert.equal(classifyCommand('npm run test:unit').shape, 'npm run test')
	assert.equal(cls('npm run test:unit'), 'npm test')
})

test('a very long command is classified on its first part and in bounded time', () => {
	const started = Date.now()
	assert.equal(cls(`bun test\n${'cat <<A\n x\n'.repeat(40_000)}`), 'bun test')
	assert.equal(cls('"\\'.repeat(40_000)), 'other')
	assert.ok(Date.now() - started < 2_000)
})

test('a redirection target is not the command, with or without a space', () => {
	const cases: readonly (readonly [string, string])[] = [
		['exec > /tmp/Private.log 2>&1', 'other'],
		['>> Private.log git status', 'git status'],
		['< Private.txt cat', 'cat'],
		['> out.txt echo hi', 'echo'],
		['2> /dev/null git status', 'git status'],
		['&> out.log bun test', 'bun test'],
	]
	for (const [command, expected] of cases) assert.equal(cls(command), expected, command)
})

test('prefix and runner flags that take a value do not make the value the program', () => {
	const cases: readonly (readonly [string, string])[] = [
		['sudo --user Private git status', 'git status'],
		['env --chdir Private git status', 'git status'],
		['xargs -a Private.txt rg x', 'rg'],
		['timeout --signal KILL 30 git status', 'git status'],
		['xargs --max-args 1 git status', 'git status'],
		['caffeinate -t 3600 bun test', 'bun test'],
		['/usr/bin/env git status', 'git status'],
		['pnpm -C web test', 'pnpm test'],
		['pnpm --filter web test', 'pnpm test'],
		['npm --prefix web test', 'npm test'],
		['bun --cwd web test', 'bun test'],
	]
	for (const [command, expected] of cases) assert.equal(cls(command), expected, command)
})

test('groups, conditions, case patterns, functions and arithmetic name no command of their own', () => {
	const cases: readonly (readonly [string, string])[] = [
		['(cd x && bun test)', 'bun test'],
		['cd x && (git status)', 'git status'],
		['if git diff --quiet; then echo clean; fi', 'git diff'],
		['case $1 in\n alpha|Private) make;;\nesac', 'make'],
		['Private () { ls; }', 'ls'],
		['(( Private += 1 ))', 'other'],
	]
	for (const [command, expected] of cases) assert.equal(cls(command), expected, command)
})

test('a sh -c wrapper over the size cap is still looked through', () => {
	const body = `rg needle ${'x'.repeat(30_000)}`
	assert.equal(cls(`bash -lc '${body}'`), 'rg')
	assert.equal(cls(`bash -lc "apply_patch <<'EOF'\n${'line\n'.repeat(5_000)}EOF"`), 'apply_patch')
})

test('a program held in a variable is the assigned word or the literal default', () => {
	const cases: readonly (readonly [string, string])[] = [
		['"${ORCA_CLI_COMMAND:-orca}" orchestration send --to x', 'orca orchestration'],
		['${ORCA_CLI_COMMAND:-orca} terminal list', 'orca terminal'],
		['${ORCA_CLI_COMMAND-orca} status', 'orca status'],
		['cd /work/repo; "${ORCA_CLI_COMMAND:-orca}" worktree ps', 'orca worktree'],
		['A=/path/to/cli; $A sub', 'cli'],
		['A=/opt/bin/orca; "$A" terminal list', 'orca terminal'],
		['A="/opt/bin/git" && ${A} status', 'git status'],
		['export CLI=gh; "$CLI" pr view 3', 'gh pr'],
		['CLI=${ORCA_CLI_COMMAND:-orca}; $CLI repo list', 'orca repo'],
		['A=${B:-node}; B=bun; $B test', 'bun test'],
		['A=/path/to/cli; B=$A; $B sub', 'cli'],
	]
	for (const [command, expected] of cases) assert.equal(cls(command), expected, command)
	assert.deepEqual(classifyCommand('"${ORCA_CLI_COMMAND:-orca}" orchestration check --wait'), {
		cls: 'orca orchestration',
		chain: false,
		shape: 'orca orchestration --wait',
	})
})

test('a variable program that cannot be read stays other', () => {
	const cases: readonly string[] = [
		'$A sub',
		'"$A" sub',
		'${A:-$B} sub',
		'${A:-two words} sub',
		'A=$(command -v orca); $A sub',
		'A="two words"; $A sub',
		'A=$B; $A sub',
		'A=x $A sub',
		'$A=1',
		'A=orca; A=$(foo); "$A" status',
		'A=orca; A=""; "$A" status',
		'A=orca; unset A; $A status',
		'A=1; $A',
		'A=1.2; ${A:-orca} s',
	]
	for (const command of cases) assert.equal(cls(command), 'other', command)
})

test('cd and sleep alone get their own class; a real command after them still wins', () => {
	assert.deepEqual(classifyCommand('cd /Users/private/project'), { cls: 'cd', chain: false, shape: 'cd' })
	assert.deepEqual(classifyCommand('sleep 30'), { cls: 'sleep', chain: false, shape: 'sleep' })
	assert.equal(cls('cd /x && cd ..'), 'cd')
	assert.equal(cls('cd x; sleep 5'), 'cd')
	assert.equal(cls('while true; do sleep 1; done'), 'sleep')
	assert.equal(cls('/bin/sleep 2'), 'sleep')
	assert.equal(cls('sleep 5 && bun test'), 'bun test')
	assert.equal(cls('cd /x && git status'), 'git status')
	assert.equal(cls('export A=1'), 'other')
	for (const command of ['cd x; source ./env.sh', 'cd x && . ./env.sh', 'cd /x && trap "rm y" EXIT']) assert.equal(cls(command), 'other', command)
	assert.equal(cls('cd x && read -r line'), 'cd')
})

test(`${SECRET}: a resolved variable program leaks only the program name`, () => {
	for (const command of [`A=/Users/${SECRET}/bin/tool; $A --x=${SECRET}`, `"\${'$'}{X:-/opt/${SECRET}/tool}" run ${SECRET}`, `cd /${SECRET}`, `sleep ${SECRET}`]) {
		const { cls: klass, shape } = classifyCommand(command)
		assert.ok(!(shape ?? '').includes('/') && !(shape ?? '').toLowerCase().includes(SECRET.toLowerCase()), `shape leaked for ${command}`)
		assert.ok(!klass.includes('/'), `cls has a path for ${command}`)
	}
	assert.equal(classifyCommand(`A=/Users/${SECRET}/bin/tool; $A --x=${SECRET}`).cls, 'tool')
	assert.equal(classifyCommand(`sleep ${SECRET}`).shape, 'sleep')
})
