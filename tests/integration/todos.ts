interface Todo {
  id: number
  title: string
  done: number
}

export function parseTodo(raw: unknown): Todo {
  if (
    typeof raw === 'object' &&
    raw !== null &&
    'id' in raw &&
    typeof raw.id === 'number' &&
    'title' in raw &&
    typeof raw.title === 'string' &&
    'done' in raw &&
    typeof raw.done === 'number'
  ) {
    return { id: raw.id, title: raw.title, done: raw.done }
  }
  throw new Error(`unexpected todo payload: ${JSON.stringify(raw)}`)
}

export function parseTodoList(raw: unknown): { todos: unknown[] } {
  if (typeof raw === 'object' && raw !== null && 'todos' in raw && Array.isArray(raw.todos)) {
    return { todos: raw.todos }
  }
  throw new Error(`unexpected todo list payload: ${JSON.stringify(raw)}`)
}
