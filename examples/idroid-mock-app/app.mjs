// PocketNotes — a mock iOS app model for the IDroidBridgeSandbox Deterministic Replay Sandbox.
//
// The model is a pure state machine: render(state) → view tree, onTap(state, id) → state.
// It runs on the replay sandbox's virtual clock and virtual main thread.
//
// Intentional, reproducible bugs (see README.md):
//   1. MobileCrash — saving a note with an empty title inserts `nil` into the notes array:
//      NSInvalidArgumentException → SIGABRT.
//   2. MobileCrash — "Export backup" with zero notes reads index 0 of an empty array:
//      NSRangeException → SIGABRT.
//   3. Freeze / UI blocking — tapping "Sync" while a sync is already running waits on the
//      sync semaphore ON THE MAIN THREAD (self-deadlock): the UI freezes and the watchdog
//      fires (ANR / 0x8badf00d) once input queues up.
//
// MIT License — playtest-swarm contributors.

class NativeException extends Error {
  constructor(exceptionName, reason) {
    super(reason);
    this.name = exceptionName;
    this.exceptionName = exceptionName;
  }
}

const W = 390;
const H = 844;
const btn = (id, text, y, extra = {}) => ({ id, kind: 'button', text, box: { x: 20, y, width: W - 40, height: 52 }, ...extra });

/** @type {import('@playtest-swarm/sandbox-core').MobileAppModel} */
const PocketNotes = {
  bundleId: 'dev.playtestswarm.pocketnotes',
  displayName: 'PocketNotes',
  viewport: { width: W, height: H },

  init(ctx) {
    ctx.log('info', 'application:didFinishLaunchingWithOptions:');
    return {
      screen: 'onboarding',
      notes: [
        { title: 'Groceries', body: 'oat milk, limes' },
        { title: 'Ideas', body: 'neon jumper level 2' },
      ],
      draft: { title: '', body: '' },
      selected: -1,
      syncing: false,
      syncDoneAt: 0,
      lastSync: 'never',
    };
  },

  render(s) {
    const nav = (text) => ({ id: 'nav.title', kind: 'navbar', text, box: { x: 0, y: 44, width: W, height: 60 } });
    switch (s.screen) {
      case 'onboarding':
        return {
          name: 'onboarding',
          background: '#ffffff',
          nodes: [
            { id: 'onb.title', kind: 'label', text: 'Welcome to PocketNotes', box: { x: 20, y: 260, width: W - 40, height: 40 } },
            { id: 'onb.sub', kind: 'label', text: 'Notes that sync everywhere', box: { x: 20, y: 310, width: W - 40, height: 30 } },
            btn('onb.continue', 'Continue', 700),
          ],
        };
      case 'home': {
        const nodes = [nav('Notes')];
        s.notes.forEach((n, i) => nodes.push({ id: `home.note.${i}`, kind: 'cell', text: n.title, box: { x: 0, y: 120 + i * 64, width: W, height: 62 }, color: '#ffffff' }));
        if (s.syncing) nodes.push({ id: 'home.banner', kind: 'banner', text: 'Syncing...', box: { x: 20, y: 560, width: W - 40, height: 36 } });
        else nodes.push({ id: 'home.lastsync', kind: 'label', text: `Last sync: ${s.lastSync}`, box: { x: 20, y: 560, width: W - 40, height: 36 } });
        nodes.push(btn('home.new', '+ New note', 610), btn('home.sync', 'Sync', 672), btn('home.settings', 'Settings', 734, { color: '#5856d6' }));
        return { name: 'home', nodes };
      }
      case 'compose':
        return {
          name: 'compose',
          nodes: [
            nav('New note'),
            { id: 'compose.title', kind: 'input', text: s.draft.title || 'Title', textColor: s.draft.title ? '#111111' : '#8e8e93', box: { x: 20, y: 130, width: W - 40, height: 52 } },
            { id: 'compose.body', kind: 'input', text: s.draft.body || 'Body', textColor: s.draft.body ? '#111111' : '#8e8e93', box: { x: 20, y: 196, width: W - 40, height: 200 } },
            btn('compose.save', 'Save', 672),
            btn('compose.cancel', 'Cancel', 734, { color: '#8e8e93' }),
          ],
        };
      case 'detail': {
        const n = s.notes[s.selected];
        return {
          name: 'detail',
          nodes: [
            nav(n.title),
            { id: 'detail.body', kind: 'label', text: n.body, box: { x: 20, y: 130, width: W - 40, height: 40 } },
            btn('detail.delete', 'Delete', 672, { color: '#ff3b30' }),
            btn('detail.back', 'Back', 734, { color: '#8e8e93' }),
          ],
        };
      }
      case 'settings':
        return {
          name: 'settings',
          nodes: [
            nav('Settings'),
            { id: 'settings.count', kind: 'label', text: `${s.notes.length} notes stored`, box: { x: 20, y: 130, width: W - 40, height: 40 } },
            btn('settings.export', 'Export backup', 610),
            btn('settings.back', 'Back', 734, { color: '#8e8e93' }),
          ],
        };
      default:
        return { name: s.screen, nodes: [] };
    }
  },

  onTap(s, id, ctx) {
    const next = { ...s, draft: { ...s.draft } };
    switch (id) {
      case 'onb.continue':
        next.screen = 'home';
        return next;
      case 'home.new':
        next.screen = 'compose';
        next.draft = { title: '', body: '' };
        return next;
      case 'home.settings':
        next.screen = 'settings';
        return next;
      case 'home.sync':
        if (s.syncing) {
          // BUG #3: re-entrant sync waits for the running sync on the main thread → deadlock.
          ctx.log('warn', 'SyncEngine.flush: waiting on syncSemaphore (main thread)');
          ctx.blockMainThread(60000, 'dispatch_semaphore_wait on main thread in SyncEngine.flush');
          return next;
        }
        next.syncing = true;
        next.syncDoneAt = ctx.now + 800;
        ctx.log('info', 'SyncEngine: started');
        return next;
      case 'compose.save': {
        const title = s.draft.title.trim() ? s.draft.title.trim() : null; // nil when empty
        if (title === null) {
          // BUG #1: -[__NSArrayM insertObject:atIndex:] with nil.
          throw new NativeException('NSInvalidArgumentException', '*** -[__NSArrayM insertObject:atIndex:]: object cannot be nil');
        }
        next.notes = [{ title, body: s.draft.body }, ...s.notes];
        next.screen = 'home';
        return next;
      }
      case 'compose.cancel':
      case 'settings.back':
      case 'detail.back':
        next.screen = 'home';
        return next;
      case 'compose.title':
      case 'compose.body':
        return next; // focus only
      case 'detail.delete':
        next.notes = s.notes.filter((_, i) => i !== s.selected);
        next.selected = -1;
        next.screen = 'home';
        return next;
      case 'settings.export': {
        // BUG #2: no empty check before reading the newest note.
        if (s.notes.length === 0) {
          throw new NativeException('NSRangeException', '*** -[__NSArrayM objectAtIndex:]: index 0 beyond bounds for empty array');
        }
        ctx.log('info', `Exported ${s.notes.length} notes`);
        next.screen = 'home';
        return next;
      }
      default:
        if (id.startsWith('home.note.')) {
          next.selected = Number(id.slice('home.note.'.length));
          next.screen = 'detail';
          return next;
        }
        return next;
    }
  },

  onText(s, id, text) {
    const next = { ...s, draft: { ...s.draft } };
    if (id === 'compose.title') next.draft.title = (s.draft.title + text).slice(0, 40);
    if (id === 'compose.body') next.draft.body = (s.draft.body + text).slice(0, 200);
    return next;
  },

  onBack(s) {
    return s.screen === 'onboarding' ? s : { ...s, screen: 'home' };
  },

  onTick(s, dt, ctx) {
    if (s.syncing && ctx.now >= s.syncDoneAt) {
      ctx.log('info', 'SyncEngine: finished');
      return { ...s, syncing: false, lastSync: `t+${Math.round(ctx.now / 1000)}s` };
    }
    return s;
  },
};

export default PocketNotes;
