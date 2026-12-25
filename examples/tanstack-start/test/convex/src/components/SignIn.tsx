import { useRouter } from '@tanstack/react-router'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { authClient } from '@/lib/auth-client'

export const SignIn = () => {
  const router = useRouter()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const options = {
    onSuccess: async () => {
      router.navigate({ to: '/' })
    },
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        void authClient.signIn.email({ email, password }, options)
      }}
    >
      <Input name="email" value={email} onChange={(e) => setEmail(e.target.value)} />
      <Input name="password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
      <Button type="submit">Sign In</Button>
      <Button type="button" onClick={() => void authClient.signUp.email({ email, password, name: 'Ana' }, options)}>
        Create an account
      </Button>
    </form>
  )
}
