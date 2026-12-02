// Routes a /api/v1/{workspaces,managers,tasks} request to its App-Router
// handler the way Next would (static segments before dynamic ones), so a test
// exercises the real route modules without a Next runtime.
import * as workspaces from '../app/(workspaces)/api/v1/workspaces/route';
import * as workspace from '../app/(workspaces)/api/v1/workspaces/[id]/route';
import * as wsRename from '../app/(workspaces)/api/v1/workspaces/[id]/rename/route';
import * as wsConfig from '../app/(workspaces)/api/v1/workspaces/[id]/config/route';
import * as wsManagers from '../app/(workspaces)/api/v1/workspaces/[id]/managers/route';
import * as wsManagersRegister from '../app/(workspaces)/api/v1/workspaces/[id]/managers/register/route';
import * as wsManagersStart from '../app/(workspaces)/api/v1/workspaces/[id]/managers/start/route';
import * as wsManagersSessions from '../app/(workspaces)/api/v1/workspaces/[id]/managers/sessions/route';
import * as wsTimeline from '../app/(workspaces)/api/v1/workspaces/[id]/timeline/route';
import * as wsTimelineEvents from '../app/(workspaces)/api/v1/workspaces/[id]/timeline/events/route';
import * as wsTasks from '../app/(workspaces)/api/v1/workspaces/[id]/tasks/route';
import * as wsTasksAssign from '../app/(workspaces)/api/v1/workspaces/[id]/tasks/assign/route';
import * as wsTasksReorder from '../app/(workspaces)/api/v1/workspaces/[id]/tasks/reorder/route';
import * as wsTask from '../app/(workspaces)/api/v1/workspaces/[id]/tasks/[taskId]/route';
import * as wsTaskAssign from '../app/(workspaces)/api/v1/workspaces/[id]/tasks/[taskId]/assign/route';
import * as wsTaskDone from '../app/(workspaces)/api/v1/workspaces/[id]/tasks/[taskId]/done/route';
import * as wsTaskUnassign from '../app/(workspaces)/api/v1/workspaces/[id]/tasks/[taskId]/unassign/route';
import * as managers from '../app/(workspaces)/api/v1/managers/route';
import * as managersDetect from '../app/(workspaces)/api/v1/managers/detect/route';
import * as manager from '../app/(workspaces)/api/v1/managers/[id]/route';
import * as managerAttach from '../app/(workspaces)/api/v1/managers/[id]/attach/route';
import * as managerAttachBox from '../app/(workspaces)/api/v1/managers/[id]/attach-box/route';
import * as managerHeartbeat from '../app/(workspaces)/api/v1/managers/[id]/heartbeat/route';
import * as managerMessage from '../app/(workspaces)/api/v1/managers/[id]/message/route';
import * as managerNotes from '../app/(workspaces)/api/v1/managers/[id]/notes/route';
import * as managerPin from '../app/(workspaces)/api/v1/managers/[id]/pin/route';
import * as managerResume from '../app/(workspaces)/api/v1/managers/[id]/resume/route';
import * as managerStop from '../app/(workspaces)/api/v1/managers/[id]/stop/route';
import * as tasks from '../app/(workspaces)/api/v1/tasks/route';

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => unknown;
type Mod = Record<string, unknown>;

// Most specific first: a static segment beats a dynamic one at the same depth.
const ROUTES: [RegExp, Mod, string[]][] = [
  [/^\/workspaces$/, workspaces, []],
  [/^\/workspaces\/([^/]+)$/, workspace, ['id']],
  [/^\/workspaces\/([^/]+)\/rename$/, wsRename, ['id']],
  [/^\/workspaces\/([^/]+)\/config$/, wsConfig, ['id']],
  [/^\/workspaces\/([^/]+)\/managers$/, wsManagers, ['id']],
  [/^\/workspaces\/([^/]+)\/managers\/register$/, wsManagersRegister, ['id']],
  [/^\/workspaces\/([^/]+)\/managers\/start$/, wsManagersStart, ['id']],
  [/^\/workspaces\/([^/]+)\/managers\/sessions$/, wsManagersSessions, ['id']],
  [/^\/workspaces\/([^/]+)\/timeline$/, wsTimeline, ['id']],
  [/^\/workspaces\/([^/]+)\/timeline\/events$/, wsTimelineEvents, ['id']],
  [/^\/workspaces\/([^/]+)\/tasks$/, wsTasks, ['id']],
  [/^\/workspaces\/([^/]+)\/tasks\/assign$/, wsTasksAssign, ['id']],
  [/^\/workspaces\/([^/]+)\/tasks\/reorder$/, wsTasksReorder, ['id']],
  [/^\/workspaces\/([^/]+)\/tasks\/([^/]+)$/, wsTask, ['id', 'taskId']],
  [/^\/workspaces\/([^/]+)\/tasks\/([^/]+)\/assign$/, wsTaskAssign, ['id', 'taskId']],
  [/^\/workspaces\/([^/]+)\/tasks\/([^/]+)\/done$/, wsTaskDone, ['id', 'taskId']],
  [/^\/workspaces\/([^/]+)\/tasks\/([^/]+)\/unassign$/, wsTaskUnassign, ['id', 'taskId']],
  [/^\/managers$/, managers, []],
  [/^\/managers\/detect$/, managersDetect, []],
  [/^\/managers\/([^/]+)$/, manager, ['id']],
  [/^\/managers\/([^/]+)\/attach$/, managerAttach, ['id']],
  [/^\/managers\/([^/]+)\/attach-box$/, managerAttachBox, ['id']],
  [/^\/managers\/([^/]+)\/heartbeat$/, managerHeartbeat, ['id']],
  [/^\/managers\/([^/]+)\/message$/, managerMessage, ['id']],
  [/^\/managers\/([^/]+)\/notes$/, managerNotes, ['id']],
  [/^\/managers\/([^/]+)\/pin$/, managerPin, ['id']],
  [/^\/managers\/([^/]+)\/resume$/, managerResume, ['id']],
  [/^\/managers\/([^/]+)\/stop$/, managerStop, ['id']],
  [/^\/tasks$/, tasks, []],
];

export async function dispatchWorkspaces(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname.replace(/^\/api\/v1/, '');
  for (const [re, mod, names] of ROUTES) {
    const m = re.exec(path);
    if (!m) continue;
    const params = Object.fromEntries(names.map((n, i) => [n, decodeURIComponent(m[i + 1]!)]));
    const handler = mod[req.method] as Handler | undefined;
    if (!handler) return new Response(null, { status: 405 });
    return (await handler(req, { params: Promise.resolve(params) })) as Response;
  }
  return new Response(null, { status: 404 });
}
