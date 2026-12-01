// Every domain's procedures, composed in the contract's shape. A domain moves
// onto the contract by adding its router here.
import { devicesRouter } from '@/app/(devices)/lib/procedures';
import { activityRouter, approvalsRouter } from '@/app/(approvals)/lib/procedures';
import { accountsRouter } from '@/app/(subscriptions)/lib/procedures';
import { skillsRouter } from '@/app/(skills)/lib/procedures';
import { projectsRouter } from '@/app/(projects)/lib/procedures';
import { systemRouter } from '@/app/(system)/lib/procedures';
import { hub } from './orpc';

export const hubRouter = hub.router({
  devices: devicesRouter,
  approvals: approvalsRouter,
  activity: activityRouter,
  accounts: accountsRouter,
  skills: skillsRouter,
  projects: projectsRouter,
  system: systemRouter,
});
