import { z } from 'zod';
import { ApiError, type Recording, type RecordingDownload } from '../client.js';
import { defineTool, type ToolDef } from '../tool.js';
import { webinarId } from './webinars.js';

/** Recordings (Results group): read-only for agents. Start, stop, upload, delete and replay mails stay REST (src/mcp/tools/index.ts REST_ONLY). */

const recordingId = z.string().uuid().describe('Recording id (UUID) from list_recordings');

export const recordingTools: ToolDef[] = [
  defineTool({
    name: 'list_recordings',
    title: 'List recordings',
    group: 'Results',
    description: 'Recordings of a webinar, newest first: {data: [{id, status, created_at, ready_at, expires_at, duration_s, ...}], replay_url}. '
      + 'status: starting | recording | uploading | processing | ready | failed | purging. expires_at null = kept while the subscription is active. '
      + 'For the MP4 file use get_recording_download.',
    scope: 'read',
    kind: 'read',
    rest: 'GET /v1/webinars/:id/recordings',
    params: { id: 'webinar_id' },
    inputSchema: { webinar_id: webinarId },
  }),
  defineTool({
    name: 'get_recording_download',
    title: 'Recording download link',
    group: 'Results',
    description: 'A download link for a webinar recording as an MP4 file, valid 5 minutes (ask again for a new one). '
      + 'Without recording_id: the newest ready recording that has not expired. '
      + 'Errors: not_ready while it is still recording or processing, recording_expired after its retention date, not_found when there is none.',
    scope: 'read',
    kind: 'read',
    rest: 'GET /v1/webinars/:id/recordings/:rid/download',
    params: { id: 'webinar_id', rid: 'recording_id' },
    inputSchema: { webinar_id: webinarId, recording_id: recordingId.optional().describe('Recording id (UUID); omit for the newest ready one') },
    run: async ({ webinar_id, recording_id }, ctx) => {
      if (recording_id) return ctx.call<RecordingDownload>({ id: webinar_id, rid: recording_id });
      const recs = (await ctx.api.request<{ data: Recording[] }>('GET', '/v1/webinars/:id/recordings', { id: webinar_id }, { tool: ctx.tool })).data;
      const at = Date.now();
      const live = (r: Recording) => !r.expires_at || new Date(r.expires_at).getTime() > at;
      const ready = recs.filter((r) => r.status === 'ready' && live(r))
        .sort((a, b) => (b.ready_at ?? b.created_at).localeCompare(a.ready_at ?? a.created_at));
      let last: ApiError | undefined;
      for (const r of ready) {
        try {
          return await ctx.call<RecordingDownload>({ id: webinar_id, rid: r.id });
        } catch (e) {
          // Expired since the list was read: take the next one.
          if (!(e instanceof ApiError) || e.code !== 'recording_expired') throw e;
          last = e;
        }
      }
      if (last || recs.some((r) => r.status === 'ready')) throw last ?? new ApiError(410, 'recording_expired', 'Every ready recording of this webinar has expired');
      if (recs.some((r) => ['starting', 'recording', 'uploading', 'processing'].includes(r.status))) {
        throw new ApiError(409, 'not_ready', 'The recording is not ready yet; try again later');
      }
      throw new ApiError(404, 'not_found', 'This webinar has no recording');
    },
  }),
];
