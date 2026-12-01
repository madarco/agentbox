import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { parse as parseYaml } from 'yaml';
import { describe, expect, it } from 'vitest';
import { parseUserConfig } from '../src/parse.js';
import { BUILTIN_KEY_REGISTRY } from '../src/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const schemaPath = resolve(here, '..', 'schema', 'user-config.schema.json');
const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as Record<string, unknown>;
const ajv = new Ajv2020({ allErrors: true, strict: false });
const validate = ajv.compile(schema);

interface Fixture {
  name: string;
  yaml: string;
}

const VALID: Fixture[] = [
  { name: 'empty', yaml: '' },
  { name: 'box only', yaml: 'box:\n  hostSnapshot: true\n' },
  { name: 'box defaultCheckpoint', yaml: 'box:\n  defaultCheckpoint: warm-1\n' },
  {
    name: 'account name with _',
    yaml: 'claude:\n  account: work_max\ncodex:\n  account: team-2\n',
  },
  { name: 'checkpoint maxLayers', yaml: 'checkpoint:\n  maxLayers: 3\n' },
  { name: 'engine override', yaml: 'engine:\n  kind: orbstack\n' },
  {
    name: 'kitchen sink',
    yaml: `
box:
  hostSnapshot: false
  defaultCheckpoint: warm-2
  withPlaywright: true
  withEnv: true
  vnc: true
  autoApproveHostActions: true
  isolateClaudeConfig: false
  image: agentbox/box:dev
  memory: 2048
  cpus: 4
  pidsLimit: 512
  disk: 10G
claude:
  sessionName: claude
code:
  ide: cursor
  wait: true
  timeoutMs: 60000
  autoTerminals: false
shell:
  user: vscode
  login: true
checkpoint:
  maxLayers: 5
engine:
  kind: orbstack
browser:
  default: playwright
relay:
  port: 8787
vnc:
  containerPort: 6080
portless:
  enabled: true
  stateDir: /tmp/portless
autopause:
  enabled: false
  maxRunningBoxes: 4
  idleMinutes: 30
maintenance:
  pruneProjectConfigs: false
  pruneProjectConfigsEvery: 25
`,
  },
  {
    name: 'box resource limits',
    yaml: 'box:\n  memory: 1024\n  cpus: 2\n  pidsLimit: 256\n',
  },
  { name: 'autopause only', yaml: 'autopause:\n  enabled: true\n' },
  { name: 'queue only', yaml: 'queue:\n  enabled: true\n' },
  {
    name: 'queue full',
    yaml: 'queue:\n  enabled: true\n  maxConcurrent: 5\n  maxWorking: 3\n  idleGraceSeconds: 20\n',
  },
  { name: 'queue openIn', yaml: 'queue:\n  openIn: split\n' },
  { name: 'claude install npm', yaml: 'claude:\n  install: npm\n' },
  { name: 'claude install native', yaml: 'claude:\n  install: native\n' },
  { name: 'claude tui fullscreen', yaml: 'claude:\n  tui: fullscreen\n' },
  { name: 'box hetznerLocation', yaml: 'box:\n  hetznerLocation: fsn1\n' },
  { name: 'box digitaloceanProject', yaml: 'box:\n  digitaloceanProject: client-x\n' },
  { name: 'maintenance only', yaml: 'maintenance:\n  pruneProjectConfigs: true\n' },
  { name: 'portless only', yaml: 'portless:\n  enabled: true\n' },
  { name: 'portless stateDir', yaml: 'portless:\n  enabled: false\n  stateDir: /tmp/portless\n' },
];

const INVALID: Fixture[] = [
  {
    name: 'wrong type for bool',
    yaml: 'box:\n  hostSnapshot: yes\n', // yaml parses bare yes as bool, but YAML 1.2 returns string
  },
  {
    name: 'renamed key box.snapshot',
    yaml: 'box:\n  snapshot: true\n',
  },
  {
    name: 'wrong type for string',
    yaml: 'box:\n  image: 42\n',
  },
  {
    name: 'wrong type for int',
    yaml: 'code:\n  timeoutMs: "120000"\n',
  },
  {
    name: 'box.memory wrong type',
    yaml: 'box:\n  memory: "2g"\n',
  },
  {
    name: 'unknown enum value',
    yaml: 'engine:\n  kind: podman\n',
  },
  {
    name: 'unknown browser value',
    yaml: 'browser:\n  default: firefox\n',
  },
  {
    name: 'autopause wrong type for int',
    yaml: 'autopause:\n  idleMinutes: "30"\n',
  },
  {
    name: 'queue wrong type for int',
    yaml: 'queue:\n  maxWorking: "3"\n',
  },
  {
    name: 'queue openIn unknown enum value',
    yaml: 'queue:\n  openIn: same\n',
  },
  {
    name: 'box.hetznerLocation wrong type',
    yaml: 'box:\n  hetznerLocation: 4\n',
  },
  {
    name: 'box.digitaloceanProject wrong type',
    yaml: 'box:\n  digitaloceanProject: 7\n',
  },
  {
    name: 'claude install unknown enum value',
    yaml: 'claude:\n  install: yarn\n',
  },
  {
    name: 'renamed key box.claudeInstall',
    yaml: 'box:\n  claudeInstall: npm\n',
  },
  {
    name: 'renamed key box.claudeTui',
    yaml: 'box:\n  claudeTui: fullscreen\n',
  },
  {
    name: 'maintenance wrong type for int',
    yaml: 'maintenance:\n  pruneProjectConfigsEvery: "50"\n',
  },
  {
    name: 'portless wrong type for bool',
    yaml: 'portless:\n  enabled: 1\n',
  },
];

/**
 * Unknown keys are the ONE place parser and schema deliberately disagree.
 *
 * The schema stays `additionalProperties: false` — it powers editor
 * autocomplete, where flagging a typo as you type is exactly what you want. The
 * *parser* only warns and skips, because it is inlined into provider plugins and
 * into the box image: a copy older than the CLI that wrote the config must not
 * refuse to run (see parse.ts's ParseOptions, docs/provider-plugins.md).
 */
const UNKNOWN_KEYS: Fixture[] = [
  { name: 'unknown branch', yaml: 'foo:\n  bar: 1\n' },
  { name: 'unknown leaf', yaml: 'box:\n  snorshot: true\n' },
  { name: 'box.cpu unknown sibling', yaml: 'box:\n  cpu: 2\n' },
  { name: 'autopause unknown leaf', yaml: 'autopause:\n  idleMins: 30\n' },
  { name: 'maintenance unknown leaf', yaml: 'maintenance:\n  pruneProjectDirs: true\n' },
  { name: 'portless unknown leaf', yaml: 'portless:\n  enable: true\n' },
  { name: 'queue unknown leaf', yaml: 'queue:\n  maxWorkers: 3\n' },
  // A key we deleted reads exactly like a key we've never heard of.
  { name: 'deleted key box.vercelVcpus', yaml: 'box:\n  vercelVcpus: 4\n' },
];

describe('user-config: parser ↔ JSON schema agreement', () => {
  describe('VALID fixtures accepted by both', () => {
    for (const f of VALID) {
      it(f.name, () => {
        // Parser accepts.
        const fromParser = parseUserConfig(f.yaml, `<test:${f.name}>`);
        expect(fromParser).toBeTypeOf('object');
        // Schema accepts the parsed YAML doc (or {} for empty).
        const doc = parseYaml(f.yaml) ?? {};
        const ok = validate(doc);
        expect({ name: f.name, ok, errors: validate.errors }).toMatchObject({ ok: true });
      });
    }
  });

  describe('INVALID fixtures rejected by both', () => {
    for (const f of INVALID) {
      it(f.name, () => {
        // Parser rejects.
        expect(() => parseUserConfig(f.yaml, `<test:${f.name}>`)).toThrow();
        // Schema rejects.
        const doc = parseYaml(f.yaml) ?? {};
        const ok = validate(doc);
        // Note: YAML 1.2 disallows the YAML 1.1 `yes`/`no` shorthand for
        // booleans, so `box: { snapshot: yes }` parses to the string "yes".
        // Both parser and schema must reject (string != boolean).
        expect({ name: f.name, ok }).toMatchObject({ ok: false });
      });
    }
  });

  /**
   * The fixture lists above are curated, so a key added to `KEY_REGISTRY` but not
   * to the schema slipped through silently — 15 of them had, including whole
   * branches (`git`, `ssh`, `cloud`, `tools`). Since the schema is
   * `additionalProperties: false`, that means a user writing a perfectly valid
   * key gets a red squiggle in their editor. Check every registered key
   * exhaustively so the two can't drift again.
   */
  /**
   * BUILT-INS only. `KEY_REGISTRY` also carries the settings declared by agents
   * installed with `agentbox agent add`, which are a property of one machine's
   * install set — the shipped schema must describe what this BUILD knows, or it
   * would flag a key on any machine but the one that generated it.
   */
  describe('every built-in key exists in the JSON schema', () => {
    const node = (key: string): Record<string, unknown> | null => {
      let cur = schema;
      for (const part of key.split('.')) {
        const props = cur['properties'] as Record<string, Record<string, unknown>> | undefined;
        const next = props?.[part];
        if (!next) return null;
        cur = next;
      }
      return cur;
    };

    it('has no missing keys', () => {
      const missing = BUILTIN_KEY_REGISTRY.filter((d) => !d.hidden)
        .map((d) => d.key)
        .filter((k) => node(k) === null);
      expect(missing).toEqual([]);
    });

    it('leaves hidden keys out of the published schema', () => {
      const shown = BUILTIN_KEY_REGISTRY.filter((d) => d.hidden && node(d.key) !== null);
      expect(shown.map((d) => d.key)).toEqual([]);
    });

    for (const desc of BUILTIN_KEY_REGISTRY.filter((d) => d.type === 'enum' && !d.hidden)) {
      it(`${desc.key} enum matches the registry`, () => {
        // A drifted enum is worse than a missing key: the editor rejects a value
        // the parser accepts, with no hint as to which side is wrong.
        //
        // A key that also accepts a provider spec (`box.provider`) is a `oneOf`
        // in the schema — the enum branch is what must match the registry, and
        // the second branch is the pattern the parser widens to.
        const n = node(desc.key);
        const oneOf = n?.['oneOf'] as Array<Record<string, unknown>> | undefined;
        if (desc.allowProviderSpec) {
          expect(oneOf?.[0]?.['enum']).toEqual([...(desc.enumValues ?? [])]);
          expect(oneOf?.[1]?.['pattern']).toBeTruthy();
          return;
        }
        expect(n?.['enum']).toEqual([...(desc.enumValues ?? [])]);
      });
    }

    for (const desc of BUILTIN_KEY_REGISTRY.filter((d) => d.type === 'enum-list' && !d.hidden)) {
      it(`${desc.key} enum-list pattern accepts every declared member`, () => {
        // An `enum-list` is a comma-separated SUBSET, so it cannot be a JSON
        // Schema `enum`. The pattern is the only thing standing between the
        // editor and a value the parser accepts, so check it member by member
        // rather than comparing the regex source to a hand-written copy.
        const n = node(desc.key);
        const pattern = n?.['pattern'];
        expect(pattern, `${desc.key} must be a pattern, not an enum`).toBeTruthy();
        const re = new RegExp(String(pattern));
        const members = [...(desc.enumValues ?? [])];
        for (const m of members) expect(re.test(m), `${desc.key} rejects "${m}"`).toBe(true);
        // And a combination of the non-sentinel members.
        const combinable = members.filter((m) => m !== 'none');
        if (combinable.length > 1) {
          expect(re.test(combinable.join(',')), `${desc.key} rejects a combination`).toBe(true);
        }
        expect(re.test('definitely-not-a-member')).toBe(false);
      });
    }
  });

  describe('UNKNOWN-KEY fixtures: schema rejects, parser warns and skips', () => {
    for (const f of UNKNOWN_KEYS) {
      it(f.name, () => {
        // Parser accepts, reports the key, and does not apply it.
        const warnings: string[] = [];
        const fromParser = parseUserConfig(f.yaml, `<test:${f.name}>`, {
          onWarning: (m) => warnings.push(m),
        });
        expect(fromParser).toBeTypeOf('object');
        expect(warnings).toHaveLength(1);
        // Schema still rejects (editor autocomplete stays strict).
        const doc = parseYaml(f.yaml) ?? {};
        expect({ name: f.name, ok: validate(doc) }).toMatchObject({ ok: false });
      });
    }
  });
});
