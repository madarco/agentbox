// The box's web and desktop URLs, minted at click time.
import { readServiceUrlFields, serviceAgentForBox, serviceSignInUrl } from '@agentbox/sandbox-core';
import { resolveVncViewerUrl } from '@agentbox/sandbox-docker';
import type { BoxWebUrlResult, HubBackend, VncUrlResult } from '../../../lib/boxes/backend-types';
import { errMsg, resolveBoxProvider, type BoxBackendDeps } from './box-access';
import { vncUnavailableReason } from './vnc-link';

export function createBoxLinksBackend({
  hydrate,
}: BoxBackendDeps): Pick<HubBackend, 'webUrl' | 'vncUrl'> {
  return {
    async webUrl(id): Promise<BoxWebUrlResult> {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, error: `box ${id} not found` };
        // Probe rather than trust the record: a URL minted against a stopped
        // box answers with a connection error, and the token read below would
        // be an exec into a box that is not there.
        const state = await rp.provider.probeState(rp.box);
        if (state !== 'running') {
          return { ok: false, error: `box ${rp.box.name} is ${state}; start it first` };
        }
        const url = await rp.provider.resolveUrl(rp.box, { kind: 'web' });
        if (!url) return { ok: false, error: `box ${rp.box.name} publishes no web URL` };
        // Only a service agent has a UI of its own to sign in to. Everything
        // else gets its plain URL back, which is what every client already had.
        // Scanned across the box's agents, not read off `lastAgent`: running
        // `agentbox claude` in a bot's box moves that field while the gateway
        // keeps running, and the dashboard would silently go back to prompting.
        const spec = serviceAgentForBox(rp.box);
        const fields = spec?.service?.urlFields ?? [];
        if (fields.length === 0) return { ok: true, url, signInUrl: null, signInPending: false };
        const values = await readServiceUrlFields(rp.provider, rp.box, fields);
        const signInUrl = serviceSignInUrl(url, values);
        // A daemon that declares a token and gave none is not up yet: reading it
        // goes through the daemon's own CLI, which needs the gateway running.
        // Say so, rather than hand back a URL that opens on a dead port.
        return { ok: true, url, signInUrl, signInPending: signInUrl === null };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
    async vncUrl(id, opts): Promise<VncUrlResult> {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, error: `box ${id} not found` };
        // Probe rather than trust `cloud.lastState`: it lags an out-of-band stop,
        // and a signed URL minted against a stopped sandbox 502s in the browser.
        const state = await rp.provider.probeState(rp.box);
        const why = vncUnavailableReason(rp.box, state);
        if (why) return { ok: false, error: why };
        const url = await resolveVncViewerUrl(rp.box, rp.provider, opts ?? {});
        return { ok: true, url, ...(opts?.ttl === undefined ? {} : { ttl: opts.ttl }) };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
  };
}
