import { useEffect, useState, useCallback, useRef } from 'react';
import { api, authApi } from 'cdk-blocks';
import { AccountMenuBar, onAuthChange, StatusMessage, type AuthUserOf } from 'aws-cdk-blocks/ui';

// Backend APIs are fully typed — hover over api.* for signatures.
// Building Block docs: npm run docs lists the blocks; npm run docs <Block>... prints their docs (--help for more)

type Todo = { todoId: string; title: string; completed: boolean; priority: number; version: number };
// The signed-in user (groups, attributes, userSub), typed by the backend's `authApi`.
type User = AuthUserOf<typeof authApi>;
type SortBy = 'priority' | 'title' | undefined;

function TodoApp() {
  const [todos, setTodos] = useState<Todo[]>([]);
  const [newTitle, setNewTitle] = useState('');
  const [newPriority, setNewPriority] = useState(2);
  const [sortBy, setSortBy] = useState<SortBy>(undefined);
  const [status] = useState(() => StatusMessage({ testId: 'todo-status' }));
  const statusRef = useRef<HTMLDivElement>(null);

  // Attached once outside React's render output so re-renders never remount
  // the live region — a region that stays mounted is what screen readers announce.
  useEffect(() => {
    statusRef.current?.appendChild(status.element);
    return () => status.element.remove();
  }, [status]);

  const run = useCallback(async (action: () => Promise<unknown>, failure: string): Promise<boolean> => {
    try {
      await action();
      status.set('idle');
      return true;
    } catch (e) {
      status.set('error', `${failure}: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }, [status]);

  const load = useCallback(async () => {
    await run(async () => setTodos(await api.listTodos(sortBy)), 'Could not load todos');
  }, [sortBy, run]);

  useEffect(() => { load(); }, [load]);

  // Listen for changes from other tabs/users. Access to the channel ends after about an hour, and a
  // connection can fail. Then ask for the channel again, and wait longer each time unless the last
  // subscription held for a minute.
  useEffect(() => {
    let mounted = true;
    let unsubscribe = () => {};
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDelay = 1000;

    const retry = () => {
      // A refused subscribe reports its failure twice: through `established` and through `onDisconnect`.
      if (retryTimer || !mounted) return;
      // The random part keeps pages that lost their connection together from coming back together.
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        listen(true);
      }, Math.random() * retryDelay);
      retryDelay = Math.min(retryDelay * 2, 60_000);
    };

    const listen = async (reload = false) => {
      try {
        const channel = await api.subscribeTodos();
        if (!mounted) return;
        const startedAt = Date.now();
        const sub = channel.subscribe({
          onMessage: load,
          // Messages sent while the connection is down are lost, so load again once it is back.
          onReconnect: load,
          onDisconnect: (reason) => {
            if (reason !== 'error') return;
            sub.unsubscribe();
            if (Date.now() - startedAt > 60_000) retryDelay = 1000;
            retry();
          },
        });
        unsubscribe = () => sub.unsubscribe();
        await sub.established;
        if (reload) await load();
      } catch {
        retry();
      }
    };

    listen();
    return () => {
      mounted = false;
      clearTimeout(retryTimer);
      unsubscribe();
    };
  }, [load]);

  const addTodo = async () => {
    if (!newTitle.trim()) return;
    if (!(await run(() => api.createTodo(newTitle.trim(), newPriority), 'Could not add todo'))) return;
    setNewTitle('');
    await load();
  };

  const toggle = async (todoId: string) => {
    try { await api.toggleTodo(todoId); } catch {}
    await load();
  };

  const changePriority = async (todoId: string, priority: number) => {
    try { await api.updatePriority(todoId, priority); } catch {}
    await load();
  };

  const remove = async (todoId: string) => {
    if (!(await run(() => api.deleteTodo(todoId), 'Could not delete todo'))) return;
    await load();
  };

  return (
    <div>
      <h2>Todos</h2>
      <div style={{ marginBottom: 12, display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}>
        <input
          value={newTitle}
          onChange={e => setNewTitle(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && addTodo()}
          placeholder="What needs to be done?"
          style={{ flex: 1, minWidth: 200, padding: 8 }}
        />
        <select value={newPriority} onChange={e => setNewPriority(Number(e.target.value))}>
          <option value={1}>🔴 High</option>
          <option value={2}>🟡 Medium</option>
          <option value={3}>🟢 Low</option>
        </select>
        <button className="bb-button bb-button-primary" onClick={addTodo}>Add</button>
      </div>
      <div style={{ marginBottom: 12, fontSize: '0.85em', color: 'var(--bb-color-text-muted, #666)' }}>
        Sort:{' '}
        <button onClick={() => setSortBy(undefined)} style={{ fontWeight: !sortBy ? 'bold' : 'normal' }}>Default</button>{' '}
        <button onClick={() => setSortBy('priority')} style={{ fontWeight: sortBy === 'priority' ? 'bold' : 'normal' }}>Priority</button>{' '}
        <button onClick={() => setSortBy('title')} style={{ fontWeight: sortBy === 'title' ? 'bold' : 'normal' }}>Title</button>
      </div>
      <ul style={{ listStyle: 'none', padding: 0 }}>
        {todos.map(t => (
          <li key={t.todoId} style={{ margin: '10px 0', display: 'flex', alignItems: 'center', gap: 8, textDecoration: t.completed ? 'line-through' : 'none', opacity: t.completed ? 0.5 : 1 }}>
            <input type="checkbox" checked={t.completed} onChange={() => toggle(t.todoId)} />
            <span style={{ flex: 1 }}>{t.title}</span>
            <select value={t.priority} onChange={e => changePriority(t.todoId, Number(e.target.value))}>
              <option value={1}>🔴 High</option>
              <option value={2}>🟡 Medium</option>
              <option value={3}>🟢 Low</option>
            </select>
            <button onClick={() => remove(t.todoId)}>×</button>
          </li>
        ))}
      </ul>
      <div ref={statusRef} />
      <p style={{ color: 'var(--bb-color-text-muted, #888)', fontSize: '0.85em' }}>{todos.filter(t => !t.completed).length} remaining</p>
    </div>
  );
}

export function App() {
  const [user, setUser] = useState<User | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (menuRef.current && !menuRef.current.hasChildNodes()) {
      menuRef.current.appendChild(AccountMenuBar(authApi));
    }
  }, []);

  useEffect(() => {
    return onAuthChange(authApi, (u) => setUser(u));
  }, []);

  return (
    <div>
      <div ref={menuRef} />
      <h1>CDK Blocks App</h1>
      <p style={{ color: 'var(--bb-color-text-muted, #666)', fontSize: '0.9em', lineHeight: 1.5, marginBottom: 24 }}>
        This starter app demonstrates:
        {' '}<strong>authentication</strong> with cross-tab coordination,
        {' '}<strong>real-time sync</strong> across browser tabs,
        and <strong>todos stored in a KVStore</strong> with per-user isolation.
      </p>
      {!user && <p>Sign in to get started. New accounts confirm their email with a 6-digit code — locally, it is printed in the <code>npm run dev</code> terminal.</p>}
      {user && <TodoApp />}
    </div>
  );
}
