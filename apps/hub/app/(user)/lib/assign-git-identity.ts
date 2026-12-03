// The git step of a reassign: the box's commits move to the new owner's
// identity. Push and PR tokens need no step, the relay resolves them from the
// current owner on every call.
import { registerAssignStep, type AssignStep } from '../../(boxes)/lib/assign';
import { hasUsers } from '../../(iam)/lib/people';
import { reassignBoxGitIdentity, type OwnerIdentityDeps } from './git-identity';

export function gitIdentityAssignStep(
  deps: { hasUsers?: () => boolean; identity?: OwnerIdentityDeps } = {},
): AssignStep {
  return {
    name: 'git-identity',
    async run(ctx, assign) {
      if (!(deps.hasUsers ?? hasUsers)())
        return 'this hub has no users: the identity is left as it is';
      if (!ctx.record)
        return 'this hub has no record of the box, so its git identity was left as it is';
      if (!assign.execInBox) throw new Error('this hub cannot run commands in the box');
      const record = ctx.record;
      let stopped = false;
      const identity = await reassignBoxGitIdentity({
        newOwnerUserId: ctx.to,
        ...(deps.identity ? { deps: deps.identity } : {}),
        exec: async (argv) => {
          const r = await assign.execInBox!(record, argv);
          if (r === null) {
            stopped = true;
            return { exitCode: 1, stdout: '', stderr: 'the box is not running' };
          }
          return r;
        },
      }).catch((err: unknown) => {
        if (stopped) {
          throw new Error(
            'the box is not running, so it still commits as the previous owner: start it and reassign again',
          );
        }
        throw err;
      });
      return `commits as ${identity.name} <${identity.email}>`;
    },
  };
}

registerAssignStep(gitIdentityAssignStep());
