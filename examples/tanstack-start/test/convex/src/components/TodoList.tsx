import { useMutation } from 'convex/react'
import { api } from '~/convex/_generated/api'
import { convexQuery } from '@convex-dev/react-query'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Id } from '~/convex/_generated/dataModel'
import { useSuspenseQuery } from '@tanstack/react-query'

// Optimistic todos get a placeholder id until the server assigns a real one.
// Buttons on a placeholder are disabled, since the server can't act on it.
const isPlaceholder = (id: string) => id.startsWith('optimistic:')

// Mutations w/ optimistic updates
const useCreateTodo = () =>
  useMutation(api.todos.create).withOptimisticUpdate((localStore, args) => {
    const todos = localStore.getQuery(api.todos.get)
    if (!todos) {
      return
    }
    const user = localStore.getQuery(api.auth.getCurrentUser)
    if (!user) {
      return
    }
    localStore.setQuery(api.todos.get, {}, [
      {
        _id: `optimistic:${crypto.randomUUID()}` as Id<'todos'>,
        _creationTime: Date.now(),
        text: args.text,
        completed: false,
        userId: user._id,
      },
      ...todos,
    ])
  })

const useToggleCompleted = () =>
  useMutation(api.todos.toggle).withOptimisticUpdate((localStore, args) => {
    const todos = localStore.getQuery(api.todos.get)
    if (!todos) {
      return
    }
    const index = todos.findIndex((todo) => todo._id === args.id)
    const todo = todos[index]
    if (!todo) {
      return
    }
    localStore.setQuery(
      api.todos.get,
      {},
      todos.toSpliced(index, 1, {
        ...todo,
        completed: !todo.completed,
      }),
    )
  })

const useRemoveTodo = () =>
  useMutation(api.todos.remove).withOptimisticUpdate((localStore, args) => {
    const todos = localStore.getQuery(api.todos.get)
    if (!todos) {
      return
    }
    const index = todos.findIndex((todo) => todo._id === args.id)
    localStore.setQuery(api.todos.get, {}, todos.toSpliced(index, 1))
  })

export const AddTodoForm = () => {
  const create = useCreateTodo()
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        const text = String(new FormData(e.currentTarget).get('text'))
        create({ text: text.trim() })
        e.currentTarget.reset()
      }}
    >
      <Input name="text" placeholder="Add a new todo..." />
      <Button type="submit">Add</Button>
    </form>
  )
}

export const TodoList = () => {
  const { data: todos } = useSuspenseQuery(convexQuery(api.todos.get, {}))
  const toggle = useToggleCompleted()
  const remove = useRemoveTodo()

  return (
    <main>
      <div>
        <AddTodoForm />
        <ul>
          {todos.map((todo) => (
            <li key={todo._id}>
              <Button
                disabled={isPlaceholder(todo._id)}
                onClick={() => toggle({ id: todo._id })}
              >
                {todo.completed ? 'Done' : 'To do'}
              </Button>
              <span>{todo.text}</span>
              <Button
                disabled={isPlaceholder(todo._id)}
                onClick={() => remove({ id: todo._id })}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
        {todos.length === 0 && <p>No todos yet. Add one above!</p>}
      </div>
    </main>
  )
}
