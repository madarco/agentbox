// Every domain's procedures, composed in the contract's shape. A domain moves
// onto the contract by adding its router here.
import { benchmarksRouter } from '@/app/(benchmarks)/lib/procedures';
import { devicesRouter } from '@/app/(devices)/lib/procedures';
import { iamRouter } from '@/app/(iam)/lib/procedures';
import { userRouter } from '@/app/(user)/lib/procedures';
import { activityRouter, approvalsRouter } from '@/app/(approvals)/lib/procedures';
import { accountsRouter } from '@/app/(subscriptions)/lib/procedures';
import { historyRouter } from '@/app/(history)/lib/procedures';
import { usageRouter } from '@/app/(usage)/lib/procedures';
import { skillsRouter } from '@/app/(skills)/lib/procedures';
import { mcpRouter } from '@/app/(mcp)/lib/procedures';
import { mcpClientsRouter } from '@/app/(mcp-clients)/lib/procedures';
import { projectsRouter } from '@/app/(projects)/lib/procedures';
import { systemRouter } from '@/app/(system)/lib/procedures';
import { managersRouter, tasksRouter, workspacesRouter } from '@/app/(workspaces)/lib/procedures';
import { boxesRouter, jobsRouter } from '@/app/(boxes)/lib/procedures';
import { hub } from './orpc';

export const hubRouter = hub.router({
  devices: devicesRouter,
  iam: iamRouter,
  user: userRouter,
  benchmarks: benchmarksRouter,
  approvals: approvalsRouter,
  activity: activityRouter,
  accounts: accountsRouter,
  history: historyRouter,
  usage: usageRouter,
  skills: skillsRouter,
  mcp: mcpRouter,
  mcpClients: mcpClientsRouter,
  projects: projectsRouter,
  system: systemRouter,
  workspaces: workspacesRouter,
  managers: managersRouter,
  tasks: tasksRouter,
  boxes: boxesRouter,
  jobs: jobsRouter,
});
