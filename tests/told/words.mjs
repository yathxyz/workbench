// What is said and done in the session: the same words for each harness. What a harness calls its tools is in its own driver.
export const prompts = {
  greeting: 'Make the greeting polite and check it.',
  readme: 'Have a helper write the README.',
  wait: 'Wait a minute, then say hello.',
  done: 'Never mind. Is everything done?',
};
export const task = 'Write README.md: one line that says what greet.sh does.';
export const readme = 'greet.sh prints a polite greeting.\n';
export const summary = 'The greeting is polite, the test passes, and README.md is written.';
export const title = 'Polite greeting';
export const said = {
  look: 'I look at the greeting first.',
  polite: 'The greeting is polite now, and the test passes.',
  written: 'README.md is written.',
  started: 'A helper writes it now.',
  helped: 'The helper wrote README.md.',
  wait: 'I wait now.',
  done: 'Yes, everything is done.',
};
export const thought = 'The greeting is in greet.sh. I read it before I change it.';

export const files = {
  'greet.sh': '#!/bin/sh\necho "Hello"\n',
  'test.sh': `#!/bin/sh
got=$(./greet.sh)
if [ "$got" != "Good day" ]; then
  echo "expected: Good day, got: $got"
  exit 1
fi
echo "ok"
`,
};
