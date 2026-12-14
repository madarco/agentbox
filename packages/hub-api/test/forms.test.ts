// A form shows a rule's message as it is, so each must name its field: zod's
// own ("Invalid input") says nothing (zod/mini loads no locale).
import { describe, expect, it } from 'vitest';
import * as forms from '../src/forms.js';

const long = (n: number) => 'x'.repeat(n);

/** Every exported rule: values it refuses, and the field its message names. */
const RULES: Record<
  string,
  { schema: Parameters<typeof forms.formProblem>[0]; bad: unknown[]; names: RegExp }
> = {
  nameInput: { schema: forms.nameInput, bad: [1, undefined, '  ', long(65)], names: /^name / },
  emailInput: { schema: forms.emailInput, bad: [1, undefined, 'a@b'], names: /^email / },
  newPasswordInput: {
    schema: forms.newPasswordInput,
    bad: [1, 'short', long(129)],
    names: /^password /,
  },
  currentPasswordInput: { schema: forms.currentPasswordInput, bad: [1, ''], names: /^password / },
  totpCodeInput: {
    schema: forms.totpCodeInput,
    bad: [1, undefined, '12345', 'abcdef'],
    names: /^code /,
  },
  hostAliasInput: { schema: forms.hostAliasInput, bad: [1, '', 'a b'], names: /^alias / },
  hostSshInput: { schema: forms.hostSshInput, bad: [1, ' '], names: /^ssh / },
  gitNameInput: { schema: forms.gitNameInput, bad: [1, long(257)], names: /^git name / },
  gitEmailInput: { schema: forms.gitEmailInput, bad: [1, long(257)], names: /^git email / },
  credentialFieldsInput: {
    schema: forms.credentialFieldsInput,
    bad: [{}, { token: 1 }],
    names: /credential field|field token/,
  },
  deviceLabelInput: { schema: forms.deviceLabelInput, bad: [1, '', '  '], names: /^label / },
  deviceUserCodeInput: { schema: forms.deviceUserCodeInput, bad: [1, ''], names: /userCode/ },
  shareNameInput: {
    schema: forms.shareNameInput,
    bad: [1, '', '-a', 'a  b', long(40)],
    names: /^name /,
  },
  boxDisplayNameInput: {
    schema: forms.boxDisplayNameInput,
    bad: [1, long(61)],
    names: /^displayName /,
  },
  projectNameInput: { schema: forms.projectNameInput, bad: [1, '', '.x', 'a/b'], names: /^name / },
};

describe('form rules', () => {
  it('are all listed here', () => {
    const schemas = Object.entries(forms).filter(
      ([, v]) => typeof v === 'object' && v !== null && 'safeParse' in v,
    );
    expect(schemas.map(([k]) => k).sort()).toEqual(Object.keys(RULES).sort());
  });

  it.each(Object.entries(RULES))('%s names its field in every refusal', (_name, rule) => {
    for (const bad of rule.bad) {
      const problem = forms.formProblem(rule.schema, bad);
      expect(problem, JSON.stringify(bad)).toMatch(rule.names);
      expect(() => forms.parseForm(rule.schema, bad)).toThrow(problem!);
    }
  });

  it('keep what they accept', () => {
    expect(forms.parseForm(forms.nameInput, ' Ada ')).toBe('Ada');
    expect(forms.parseForm(forms.totpCodeInput, '123 456')).toBe('123456');
    expect(forms.formProblem(forms.gitNameInput, long(256))).toBeNull();
    expect(forms.formProblem(forms.boxDisplayNameInput, '')).toBeNull();
  });
});
