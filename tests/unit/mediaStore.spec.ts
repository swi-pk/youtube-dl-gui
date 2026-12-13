import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { clearMocks } from '@tauri-apps/api/mocks';
import { installTauriMock } from '../utils/tauriMock.ts';
import { useMediaStore } from '../../src/stores/media/media';
import { useMediaGroupStore } from '../../src/stores/media/group';
import { useMediaOptionsStore } from '../../src/stores/media/options';
import { useMediaDiagnosticsStore } from '../../src/stores/media/diagnostics';
import { useMediaProgressStore } from '../../src/stores/media/progress';
import { useMediaStateStore, MediaState } from '../../src/stores/media/state';
import { useSettingsStore } from '../../src/stores/settings';
import { defaultSettings } from '../../src/tauri/types/config';
import type { EntryItem, MediaAddPayload } from '../../src/tauri/types/media';
import type { Group } from '../../src/tauri/types/group';

const { notify, notifyGroup } = vi.hoisted(() => ({
  notify: vi.fn(),
  notifyGroup: vi.fn(),
}));

vi.mock('../../src/tauri/notifications', () => ({
  notify,
  notifyGroup,
}));

function createEntries(total: number, prefix = 'https://example.com/playlist'): EntryItem[] {
  return Array.from({ length: total }, (_, index) => ({
    index,
    videoUrl: `${prefix}?v=${index + 1}`,
  }));
}

function createPlaylistGroup(groupId: string, total: number): Group {
  const entries = createEntries(total);
  return {
    id: groupId,
    url: 'https://example.com/playlist',
    title: 'Playlist',
    total,
    processed: 0,
    errored: 0,
    isCombined: false,
    audioCodecs: [],
    videoCodecs: [],
    audioTracks: [],
    videoTracks: [],
    formats: [],
    filesize: 0,
    entries,
    items: {
      leader: {
        id: 'leader',
        isLeader: true,
        url: 'https://example.com/playlist',
        title: 'Playlist',
        audioCodecs: [],
        videoCodecs: [],
        audioTracks: [],
        videoTracks: [],
        formats: [],
        filesize: 0,
        entries: [...entries],
        playlistCount: total,
      },
    },
  };
}

function createItemPayload(groupId: string, total: number, number: number): MediaAddPayload {
  return {
    groupId,
    total,
    item: {
      id: `item-${number}`,
      url: `https://example.com/playlist?v=${number}`,
      title: `Item ${number}`,
      audioCodecs: [],
      formats: [],
      filesize: 0,
    },
  };
}

function createFatalPayload(groupId: string, number: number): MediaFatal {
  return {
    id: `item-${number}`,
    groupId,
    exitCode: 1,
    internal: false,
    message: 'ERROR: [youtube] Video unavailable',
    details: null,
    timestamp: Date.now(),
  };
}

function flushAsync() {
  return new Promise(resolve => setTimeout(resolve, 0));
}

describe('media store', () => {
  beforeEach(() => {
    notify.mockReset();
    notifyGroup.mockReset();
    clearMocks();
  });

  afterEach(() => {
    clearMocks();
  });

  it('applies input filter overrides when dispatching media info fetches', async () => {
    const settingsStore = useSettingsStore();
    Object.assign(settingsStore.settings, structuredClone(defaultSettings));
    settingsStore.settings.inputFilters = {
      ...settingsStore.settings.inputFilters,
      minSize: { value: 50, unit: 'MB' },
      dateFilter: { mode: 'after', value: '2026-06-01' },
    };

    const calls: Array<Record<string, unknown>> = [];
    installTauriMock({
      media_info: (_cmd, args) => {
        const payload = args as Record<string, unknown>;
        calls.push(payload);
        return payload.groupId as string;
      },
    });

    const mediaStore = useMediaStore();
    const groupId = await mediaStore.dispatchMediaInfoFetch('https://example.com/video');

    expect(groupId).toBeTypeOf('string');
    expect(calls).toHaveLength(1);
    expect(calls[0].overrides).toEqual({
      inputFilters: {
        minFilesize: '50M',
        dateafter: '20260601',
      },
    });
  });

  it('expands playlists with the selected subset and updates overrides', async () => {
    let expandArgs: Record<string, unknown> | undefined;
    installTauriMock({
      media_playlist_expand: (_cmd, args) => {
        expandArgs = args as Record<string, unknown>;
        return 'group-1';
      },
    });

    const groupStore = useMediaGroupStore();
    const optionsStore = useMediaOptionsStore();
    const stateStore = useMediaStateStore();
    const mediaStore = useMediaStore();

    const group = createPlaylistGroup('group-1', 3);
    groupStore.createGroup(group);
    optionsStore.setOverrides('group-1', {
      inputFilters: {
        matchFilters: '!is_live',
      },
    });

    await mediaStore.expandPlaylistGroup('group-1', {
      rows: [{ id: 'row-1', type: 'range', start: 1, end: 2 }],
    });

    expect(group.entries?.map(entry => entry.videoUrl)).toEqual([
      'https://example.com/playlist?v=1',
      'https://example.com/playlist?v=2',
    ]);
    expect(stateStore.getGroupState('group-1')).toBe(MediaState.fetchingList);
    expect(optionsStore.getOverrides('group-1')).toEqual({
      inputFilters: {
        matchFilters: '!is_live',
        playlistItems: '1:2',
      },
    });
    expect(expandArgs).toMatchObject({
      groupId: 'group-1',
      entries: group.entries,
      overrides: {
        inputFilters: {
          matchFilters: '!is_live',
          playlistItems: '1:2',
        },
      },
    });
  });

  it('removes playlist item overrides when selecting the full playlist', async () => {
    installTauriMock({
      media_playlist_expand: () => 'group-1',
    });

    const groupStore = useMediaGroupStore();
    const optionsStore = useMediaOptionsStore();
    const mediaStore = useMediaStore();

    const group = createPlaylistGroup('group-1', 2);
    groupStore.createGroup(group);
    optionsStore.setOverrides('group-1', {
      inputFilters: {
        playlistItems: '1',
      },
    });

    await mediaStore.expandPlaylistGroup('group-1', { rows: [] });

    expect(optionsStore.getOverrides('group-1')).toBeUndefined();
    expect(group.entries).toHaveLength(2);
  });

  it('falls back to playlist selection when auto-expanding a skipped playlist fails', async () => {
    installTauriMock({
      media_playlist_expand: () => {
        throw new Error('expand failed');
      },
    });

    const groupStore = useMediaGroupStore();
    const stateStore = useMediaStateStore();
    const mediaStore = useMediaStore();

    groupStore.createGroup({
      id: 'group-1',
      url: 'https://example.com/playlist',
      total: 1,
      processed: 0,
      errored: 0,
      isCombined: false,
      audioCodecs: [],
      videoCodecs: [],
      audioTracks: [],
      videoTracks: [],
      formats: [],
      filesize: 0,
      skipPlaylistSelection: true,
      items: {
        placeholder: {
          id: 'placeholder',
          isLeader: true,
          url: 'https://example.com/playlist',
          audioCodecs: [],
          formats: [],
          filesize: 0,
        },
      },
    });

    const payload: MediaAddPayload = {
      groupId: 'group-1',
      total: 2,
      item: {
        id: 'leader',
        url: 'https://example.com/playlist',
        title: 'Playlist',
        audioCodecs: [],
        formats: [],
        filesize: 0,
        entries: createEntries(2),
      },
    };

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    mediaStore.processMediaAddPayload(payload);
    await flushAsync();

    expect(stateStore.getState('leader')).toBe(MediaState.playlistSelection);

    consoleError.mockRestore();
  });

  describe('when playlist items fail to load', () => {
    it('readies a split playlist when the last item to load is unavailable', () => {
      const groupStore = useMediaGroupStore();
      const mediaStore = useMediaStore();
      const stateStore = useMediaStateStore();

      groupStore.createGroup(createPlaylistGroup('group-1', 3));
      stateStore.setGroupState('group-1', MediaState.fetchingList);

      mediaStore.processMediaAddPayload(createItemPayload('group-1', 3, 1));
      mediaStore.processMediaAddPayload(createItemPayload('group-1', 3, 2));
      useMediaDiagnosticsStore().processMediaFatalPayload(createFatalPayload('group-1', 3));

      expect(groupStore.findGroupById('group-1')).toBeUndefined();
      expect(groupStore.orderedGroups.map(group => group.title)).toEqual(['Item 1', 'Item 2']);
      expect(groupStore.groupOrder.map(id => stateStore.getGroupState(id)))
        .toEqual([MediaState.configure, MediaState.configure]);
      expect(useMediaProgressStore().findAllProgress().ready).toBe(2);
    });

    it('readies a combined playlist when the last item to load is unavailable', () => {
      const groupStore = useMediaGroupStore();
      const mediaStore = useMediaStore();
      const stateStore = useMediaStateStore();
      const total = defaultSettings.performance.splitPlaylistThreshold;

      groupStore.createGroup(createPlaylistGroup('group-1', total));
      stateStore.setGroupState('group-1', MediaState.fetchingList);

      for (let number = 1; number < total; number++) {
        mediaStore.processMediaAddPayload(createItemPayload('group-1', total, number));
      }
      useMediaDiagnosticsStore().processMediaFatalPayload(createFatalPayload('group-1', total));

      expect(groupStore.findGroupById('group-1').isCombined).toBe(true);
      expect(stateStore.getGroupState('group-1')).toBe(MediaState.configure);
      expect(useMediaProgressStore().findAllProgress().ready).toBe(total - 1);
    });

    it('shows an error when every playlist item is unavailable', () => {
      const groupStore = useMediaGroupStore();
      const stateStore = useMediaStateStore();
      const diagnosticsStore = useMediaDiagnosticsStore();

      groupStore.createGroup(createPlaylistGroup('group-1', 2));
      stateStore.setGroupState('group-1', MediaState.fetchingList);

      diagnosticsStore.processMediaFatalPayload(createFatalPayload('group-1', 1));
      expect(stateStore.getGroupState('group-1')).toBe(MediaState.fetchingList);

      diagnosticsStore.processMediaFatalPayload(createFatalPayload('group-1', 2));
      expect(groupStore.findGroupById('group-1')).toBeDefined();
      expect(stateStore.getGroupState('group-1')).toBe(MediaState.error);
    });

    it.each([
      { name: 'first', failed: 1, loaded: [2, 3] },
      { name: 'last', failed: 3, loaded: [1, 2] },
    ])('still auto-downloads the rest when the $name item is unavailable', async ({ failed, loaded }) => {
      const downloads: string[] = [];
      let groupId = '';
      installTauriMock({
        media_info: (_cmd, args) => {
          groupId = (args as { groupId: string }).groupId;
          return groupId;
        },
        media_playlist_expand: () => groupId,
        media_download: (_cmd, args) => {
          downloads.push(...(args as { items: { url: string }[] }).items.map(item => item.url));
          return '';
        },
      });

      const mediaStore = useMediaStore();
      const diagnosticsStore = useMediaDiagnosticsStore();
      const result = mediaStore.addUrlBatchAndDownload(['https://example.com/playlist'], false, true);
      await flushAsync();

      mediaStore.processMediaAddPayload({
        groupId,
        total: 3,
        item: {
          id: 'leader',
          url: 'https://example.com/playlist',
          title: 'Playlist',
          audioCodecs: [],
          formats: [],
          filesize: 0,
          entries: createEntries(3),
        },
      });
      await flushAsync();

      for (const number of [1, 2, 3]) {
        if (number === failed) {
          diagnosticsStore.processMediaFatalPayload(createFatalPayload(groupId, number));
        } else {
          mediaStore.processMediaAddPayload(createItemPayload(groupId, 3, number));
        }
      }

      await expect(result).resolves.toHaveLength(2);
      expect(downloads).toEqual(loaded.map(number => `https://example.com/playlist?v=${number}`));
    });
  });
});
