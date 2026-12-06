import { Command } from 'commander';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentCliSpec } from '@agentbox/cli-kit';
import type {
  HubApiAccount,
  HubApiAccountImportResult,
} from '../src/control-plane/hub-api-client.js';
import type { AddOpts, RenewOpts } from '../src/commands/credentials-manage.js';

const io = vi.hoisted(() => ({
  accounts: [] as HubApiAccount[],
  boxes: [] as Array<{ id: string; name: string }>,
  remote: false,
  ensureImage: vi.fn(),
  ensureVolume: vi.fn(),
  signIn: vi.fn(),
  capture: vi.fn(),
  dropOrphan: vi.fn(),
  fanOut: vi.fn(),
  readDefault: vi.fn(),
  captureDefault: vi.fn(),
  fanOutDefault: vi.fn(),
  readPasted: vi.fn(),
  collectAccounts: vi.fn(),
  importAccounts: vi.fn(),
}));

vi.mock('@clack/prompts', () => ({
  cancel: vi.fn(),
  confirm: vi.fn(),
  isCancel: () => false,
  note: vi.fn(),
  outro: vi.fn(),
  select: vi.fn(),
  text: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
  spinner: () => ({ start: vi.fn(), stop: vi.fn(), message: vi.fn() }),
}));
vi.mock('@agentbox/cli-kit', () => ({
  intro: vi.fn(),
  outro: vi.fn(),
  tableSelect: vi.fn(),
  imageProgress: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  spinner: () => ({ start: vi.fn(), stop: vi.fn(), message: vi.fn() }),
}));
vi.mock('@agentbox/config', () => ({
  loadEffectiveConfig: async () => ({
    effective: { box: { image: 'base-image' } },
    layers: { project: { values: {} }, global: { values: {} } },
  }),
  getMachineId: () => 'test-machine',
  tryGetMachineId: () => 'test-machine',
  setConfigValue: vi.fn(),
  unsetConfigValue: vi.fn(),
}));
vi.mock('@agentbox/sandbox-docker', () => ({
  ensureImage: io.ensureImage,
  dropOrphanAccountVolume: io.dropOrphan,
  DEFAULT_BOX_IMAGE: 'base-image',
  volumeSettingsTarget: vi.fn(),
  writeBoxCredentialFile: vi.fn(),
}));
vi.mock('@agentbox/sandbox-core', () => ({
  resolveAgentSpec: (id: string) => ({ id, dockerVolume: `agentbox-${id}-config` }),
  readAccounts: async () => ({ version: 1, accounts: io.accounts }),
  accountDefaults: () => ({}),
  runModelAuthIngest: vi.fn(),
  findAgentSpec: vi.fn(),
  isRealAgentCredential: vi.fn(),
  planPropagateTargets: vi.fn(),
  pushCredentialToBox: vi.fn(),
  readCredentialBackup: vi.fn(),
  readState: vi.fn(),
  STATE_DIR: '/unused-test-state',
}));
vi.mock('../src/control-plane/with-hub.js', () => ({
  withHubClient: async (_opts: unknown, op: (client: unknown) => Promise<unknown>) =>
    op({
      listAccounts: async () => ({ accounts: io.accounts, agents: [] }),
      listBoxes: async () => io.boxes,
    }),
}));
vi.mock('../src/commands/hub.js', () => ({
  resolveHubTarget: async () => ({
    mode: io.remote ? 'remote' : 'local',
    onThisMachine: !io.remote,
  }),
}));
vi.mock('../src/commands/control-plane.js', () => ({
  syncAgentCredentialsIfChanged: vi.fn(),
  resolveCustodyApiTarget: async () =>
    io.remote ? { url: 'https://hub.example.test', apiKey: 'synthetic-hub-key' } : null,
}));
vi.mock('../src/control-plane/credential-import.js', () => ({
  collectAccountImportItems: io.collectAccounts,
  importAccountsToHub: io.importAccounts,
  describeImportResult: () => null,
}));
vi.mock('../src/commands/_errors.js', () => ({ handleLifecycleError: vi.fn() }));
vi.mock('../src/provider/registry.js', () => ({ providerForBox: vi.fn() }));
vi.mock('../src/lib/account-login.js', () => ({
  captureAccountLogin: io.capture,
  readPastedSecret: io.readPasted,
  PASTED_KIND_NOUN: { 'api-key': 'API key', 'setup-token': 'setup token' },
}));
vi.mock('../src/lib/login-fanout.js', () => ({
  fanOutLogin: io.fanOut,
  readDefaultVolumeLogin: io.readDefault,
  captureDefaultLogin: io.captureDefault,
  fanOutDefaultLogin: io.fanOutDefault,
}));

const VOLUME = 'agentbox-codex-config-acct-lab';
const ACCOUNT_REFS = [
  { form: 'two arguments', args: ['codex', 'lab'] },
  { form: 'legacy slash', args: ['codex/lab'] },
];
let command: Command;
let manage: typeof import('../src/commands/credentials-manage.js');
let login: typeof import('../src/agents/command/login.js');
let spec: AgentCliSpec;

function account(overrides: Partial<HubApiAccount> = {}): HubApiAccount {
  return {
    agent: 'codex',
    id: 'lab',
    kind: 'login',
    hasSecret: true,
    boxes: ['lab-box'],
    ...overrides,
  };
}

function expectDefaultUntouched(): void {
  expect(io.readDefault).not.toHaveBeenCalled();
  expect(io.captureDefault).not.toHaveBeenCalled();
  expect(io.fanOutDefault).not.toHaveBeenCalled();
}

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  io.accounts = [];
  io.boxes = [];
  io.remote = false;
  io.ensureImage.mockResolvedValue({ ref: 'login-image' });
  io.ensureVolume.mockResolvedValue(undefined);
  io.signIn.mockResolvedValue({ ok: true });
  io.capture.mockResolvedValue(undefined);
  io.fanOut.mockResolvedValue(undefined);
  io.dropOrphan.mockResolvedValue(undefined);
  io.collectAccounts.mockResolvedValue([]);
  io.importAccounts.mockResolvedValue([]);
  spec = {
    id: 'codex',
    shortName: 'Codex',
    runtime: {
      sharedVolume: 'agentbox-codex-config',
      supportsAccountLogin: true,
      ensureVolume: io.ensureVolume,
      signIn: io.signIn,
    },
  } as unknown as AgentCliSpec;
  login = await import('../src/agents/command/login.js');
  login.wireLoginAction(spec, new Command('login'));
  manage = await import('../src/commands/credentials-manage.js');
  ({ credentialsCommand: command } = await import('../src/commands/credentials.js'));
  command.exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} });
  for (const child of command.commands) child.exitOverride();
  manage.setCredentialsLocal(true);
});

describe('named Codex browser login through the credential commands', () => {
  it.each(ACCOUNT_REFS)(
    'add ($form) waits for sign-in before capturing the selected account',
    async ({ args }) => {
      let finishLogin!: () => void;
      let loginStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        loginStarted = resolve;
      });
      io.signIn.mockImplementation(
        () =>
          new Promise((resolve) => {
            loginStarted();
            finishLogin = () => resolve({ ok: true });
          }),
      );
      const pending = command.parseAsync(['--local', 'add', ...args, '--login', '--browser'], {
        from: 'user',
      });
      await Promise.race([started, pending]);
      expect(io.capture).not.toHaveBeenCalled();
      finishLogin();
      await pending;
      expect(io.ensureVolume).toHaveBeenCalledWith(
        { volume: VOLUME },
        {
          syncFromHost: true,
          image: 'login-image',
          account: 'lab',
        },
      );
      expect(io.signIn).toHaveBeenCalledWith('login-image', [], {
        passthrough: false,
        volume: VOLUME,
        loginMode: 'browser',
      });
      expect(io.capture).toHaveBeenCalledWith(spec, {
        account: { id: 'lab' },
        volume: VOLUME,
        image: 'login-image',
      });
      expect(io.fanOut).not.toHaveBeenCalled();
      expectDefaultUntouched();
    },
  );

  it.each(ACCOUNT_REFS)(
    'renew ($form) captures the browser login before propagating the selected account',
    async ({ args }) => {
      io.accounts = [account(), account({ id: 'other', boxes: ['other-box'] })];
      let finishCapture!: () => void;
      let captureStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        captureStarted = resolve;
      });
      io.capture.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            captureStarted();
            finishCapture = resolve;
          }),
      );
      const pending = command.parseAsync(['--local', 'renew', ...args, '--browser'], {
        from: 'user',
      });
      await Promise.race([started, pending]);
      expect(io.fanOut).not.toHaveBeenCalled();
      finishCapture();
      await pending;
      expect(io.signIn).toHaveBeenCalledWith('login-image', [], {
        passthrough: false,
        volume: VOLUME,
        loginMode: 'browser',
      });
      expect(io.capture).toHaveBeenCalledWith(spec, {
        account: { id: 'lab' },
        volume: VOLUME,
        image: 'login-image',
      });
      expect(io.fanOut).toHaveBeenCalledTimes(1);
      expect(io.fanOut).toHaveBeenCalledWith('codex', 'lab', { preferLocal: true });
      expectDefaultUntouched();
    },
  );

  it.each([
    { ok: false, error: 'callback unavailable' },
    { ok: false, cancelled: true },
  ])('an unsuccessful add never captures a credential ($cancelled, $error)', async (result) => {
    io.signIn.mockResolvedValue(result);
    await expect(
      manage.addCommand('codex', 'lab', { login: true, browser: true }),
    ).rejects.toThrow();
    expect(io.capture).not.toHaveBeenCalled();
    expect(io.fanOut).not.toHaveBeenCalled();
    expect(io.dropOrphan).toHaveBeenCalledWith('codex', 'lab', VOLUME);
    expectDefaultUntouched();
  });

  it('a failed capture during renewal never propagates the prior login as a new one', async () => {
    io.accounts = [account()];
    io.capture.mockRejectedValue(new Error('credential capture failed'));
    await expect(manage.renewCommand('codex', 'lab', { browser: true })).rejects.toThrow(
      'credential capture failed',
    );
    expect(io.fanOut).not.toHaveBeenCalled();
    expectDefaultUntouched();
  });

  it('a thrown login failure removes an orphan helper volume and never captures or propagates', async () => {
    io.signIn.mockRejectedValue(new Error('helper could not start'));
    await expect(manage.addCommand('codex', 'lab', { login: true, browser: true })).rejects.toThrow(
      'helper could not start',
    );
    expect(io.dropOrphan).toHaveBeenCalledWith('codex', 'lab', VOLUME);
    expect(io.capture).not.toHaveBeenCalled();
    expect(io.fanOut).not.toHaveBeenCalled();
    expectDefaultUntouched();
  });

  it('an ordinary named login keeps its existing runtime selection', async () => {
    await manage.addCommand('codex', 'lab', { login: true });
    expect(io.signIn).toHaveBeenCalledWith('login-image', [], {
      passthrough: false,
      volume: VOLUME,
    });
    expectDefaultUntouched();
  });

  it('browser renewal resolves repeated --box names and ids without widening the fan-out', async () => {
    io.accounts = [
      account({ boxes: ['lab-box-one', 'lab-box-two'] }),
      account({ id: 'other', boxes: ['other-box'] }),
    ];
    io.boxes = [
      { id: 'lab-box-one', name: 'workbench' },
      { id: 'lab-box-two', name: 'batch' },
      { id: 'other-box', name: 'other' },
    ];

    await command.parseAsync(
      [
        '--local',
        'renew',
        'codex',
        'lab',
        '--browser',
        '--box',
        'workbench',
        '--box',
        'lab-box-two',
      ],
      { from: 'user' },
    );

    expect(io.signIn).toHaveBeenCalledWith('login-image', [], {
      passthrough: false,
      volume: VOLUME,
      loginMode: 'browser',
    });
    expect(io.fanOut).toHaveBeenCalledTimes(1);
    expect(io.fanOut).toHaveBeenCalledWith('codex', 'lab', {
      preferLocal: true,
      boxIds: ['lab-box-one', 'lab-box-two'],
    });
    expectDefaultUntouched();
  });

  it('renews the local account mapped to the selected remote subscription and propagates its hub id', async () => {
    io.remote = true;
    manage.setCredentialsLocal(false);
    io.accounts = [
      account({
        id: 'lab_2',
        owner: { id: 'user-a', name: 'A' },
        importedFrom: [
          { machine: 'another-machine', id: 'default' },
          { machine: 'test-machine', id: 'lab' },
        ],
      }),
      account({ id: 'other', owner: { id: 'user-b', name: 'B' }, boxes: ['other-box'] }),
    ];
    io.importAccounts.mockResolvedValue([
      { agent: 'codex', id: 'lab', hubId: 'lab_2', action: 'updated', reason: 'newer login' },
    ]);

    await manage.renewCommand('codex', 'lab_2', { browser: true });

    expect(io.signIn).toHaveBeenCalledWith('login-image', [], {
      passthrough: false,
      volume: VOLUME,
      loginMode: 'browser',
    });
    expect(io.capture).toHaveBeenCalledWith(spec, {
      account: { id: 'lab' },
      volume: VOLUME,
      image: 'login-image',
    });
    expect(io.collectAccounts).toHaveBeenCalledWith({ only: 'codex' });
    expect(io.importAccounts).toHaveBeenCalledOnce();
    expect(io.fanOut).toHaveBeenCalledTimes(1);
    expect(io.fanOut).toHaveBeenCalledWith('codex', 'lab_2', { preferLocal: false });
    expectDefaultUntouched();
  });

  it.each<HubApiAccountImportResult>([
    {
      agent: 'codex',
      id: 'lab',
      hubId: 'other',
      action: 'renamed',
      reason: 'another subscription',
    },
    {
      agent: 'codex',
      id: 'lab',
      hubId: 'lab',
      action: 'refused',
      reason: 'account is not writable',
    },
    { agent: 'codex', id: 'lab', hubId: 'lab', action: 'removed', reason: 'account was removed' },
  ])('does not propagate a browser renewal when the hub import is $action', async (result) => {
    io.remote = true;
    manage.setCredentialsLocal(false);
    io.accounts = [account()];
    io.importAccounts.mockResolvedValue([result]);

    await expect(manage.renewCommand('codex', 'lab', { browser: true })).rejects.toThrow(
      result.action === 'renamed' ? /another subscription/ : result.reason,
    );

    expect(io.capture).toHaveBeenCalledOnce();
    expect(io.importAccounts).toHaveBeenCalledOnce();
    expect(io.fanOut).not.toHaveBeenCalled();
    expectDefaultUntouched();
  });

  it('ordinary renewal preserves the hub routing for a personal default', async () => {
    io.accounts = [account({ id: 'personal_default', personalDefault: true })];

    await manage.renewCommand('codex', 'default', { skipSignIn: true });

    expect(io.signIn).not.toHaveBeenCalled();
    expect(io.capture).not.toHaveBeenCalled();
    expect(io.fanOut).toHaveBeenCalledTimes(1);
    expect(io.fanOut).toHaveBeenCalledWith('codex', 'default', { preferLocal: true });
  });
});

describe('browser mode refuses another authentication path before sign-in', () => {
  it.each([undefined, { id: 'default' }])(
    'the shared login entry rejects browser mode targeting %j',
    async (target) => {
      await expect(
        login.runAgentLogin(spec, [], { loginMode: 'browser', account: target }),
      ).rejects.toThrow(/named Codex/);
      expect(io.ensureImage).not.toHaveBeenCalled();
      expect(io.signIn).not.toHaveBeenCalled();
      expectDefaultUntouched();
    },
  );

  it.each<[string, AddOpts]>([
    ['codex/default', { login: true, browser: true }],
    ['unsupported/lab', { login: true, browser: true }],
    ['codex/lab', { browser: true }],
    ['codex/lab', { browser: true, apiKey: true }],
    ['codex/lab', { browser: true, setupToken: true }],
    ['codex/lab', { login: true, browser: true, replace: true }],
    ['codex/lab', { login: true, browser: true, headless: true }],
    ['codex/lab', { login: true, browser: true, code: 'synthetic-code' }],
  ])('rejects add %s with %j', async (ref, opts) => {
    await expect(manage.addCommand(ref, undefined, opts)).rejects.toThrow();
    expect(io.ensureImage).not.toHaveBeenCalled();
    expect(io.signIn).not.toHaveBeenCalled();
    expect(io.readPasted).not.toHaveBeenCalled();
    expect(io.capture).not.toHaveBeenCalled();
    expectDefaultUntouched();
  });

  it.each<[Partial<HubApiAccount>, RenewOpts]>([
    [{ id: 'default' }, { browser: true }],
    [{ agent: 'unsupported' }, { browser: true }],
    [{ kind: 'api-key' }, { browser: true }],
    [{}, { browser: true, skipSignIn: true }],
    [{}, { browser: true, headless: true }],
    [{}, { browser: true, code: 'synthetic-code' }],
  ])('rejects renewal of %j with %j', async (overrides, opts) => {
    const selected = account(overrides);
    io.accounts = [selected];
    await expect(manage.renewCommand(selected.agent, selected.id, opts)).rejects.toThrow();
    expect(io.ensureImage).not.toHaveBeenCalled();
    expect(io.signIn).not.toHaveBeenCalled();
    expect(io.readPasted).not.toHaveBeenCalled();
    expect(io.fanOut).not.toHaveBeenCalled();
    expectDefaultUntouched();
  });

  it('refuses a remote named account that maps back to the local default', async () => {
    io.remote = true;
    manage.setCredentialsLocal(false);
    io.accounts = [account({ importedFrom: [{ machine: 'test-machine', id: 'default' }] })];
    await expect(manage.renewCommand('codex', 'lab', { browser: true })).rejects.toThrow(
      /--browser requires a named Codex/,
    );
    expect(io.ensureImage).not.toHaveBeenCalled();
    expect(io.signIn).not.toHaveBeenCalled();
    expect(io.fanOut).not.toHaveBeenCalled();
    expectDefaultUntouched();
  });
});
