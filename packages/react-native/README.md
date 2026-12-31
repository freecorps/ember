# @freecorps/ember-react-native

[Ember](https://github.com/freecorps/ember) for React Native and Expo: an `EmberClient` with mobile defaults
(AppState + NetInfo connectivity, a pending-mutation queue in AsyncStorage), Better Auth sign-in with the session in
SecureStore, and push registration. Re-exports `@freecorps/ember-react` (provider and hooks), so an app imports from
one place. Works in Expo Go and EAS builds: no native module is required. Push is the exception: Expo Go on
Android no longer supports remote notifications (SDK 53+), so test push in a development build.

```sh
npx expo install @freecorps/ember-react-native @freecorps/ember-client \
  @react-native-community/netinfo @react-native-async-storage/async-storage expo-secure-store
```

Optional peers, each used only when installed: `@react-native-community/netinfo`,
`@react-native-async-storage/async-storage`, `expo-secure-store`, `expo-notifications`, `expo-device`,
`expo-constants`.

## Example

From [`apps/example-expo`](https://github.com/freecorps/ember/tree/main/apps/example-expo):

```tsx
import { createEmberAuthClient, createEmberClient, EmberProvider, useEmberAuthToken } from "@freecorps/ember-react-native";

export const authClient = createEmberAuthClient({ url: EMBER_URL });  // Better Auth session in SecureStore
export const emberClient = createEmberClient({ url: EMBER_URL, auth: authClient, defaultShard: "global:main" });

function Gate() {
  const auth = useEmberAuthToken(authClient);
  if (auth.isLoading) return <ActivityIndicator />;
  return auth.isAuthenticated ? <ChatScreen auth={auth} /> : <LoginScreen auth={auth} />;
}

export default function App() {
  return <EmberProvider client={emberClient}><Gate /></EmberProvider>;
}
```

Push registration after sign-in (`usePushRegistration.ts` in the example):

```ts
const r = await registerForPush();                         // Expo push token
// or the native APNs/FCM token, for direct sends and end-to-end encryption:
// const r = await registerForPush({ kind: "device", androidChannels: [{ id: "default", name: "Messages" }], publicKey });
if (r.status === "granted") {
  await register({
    token: r.token, platform: r.platform, provider: r.provider,
    ...(r.environment ? { environment: r.environment } : {}),  // APNs sandbox or production
    ...(r.publicKey ? { publicKey: r.publicKey } : {}),        // without it the server cannot seal this device's pushes
  });
}
```

## Entry points

- `createEmberClient(options)`: `new EmberClient` with `auth` (an `EmberAuthClient` or a token fetcher), `storage`
  (AsyncStorage by default, `"memory"`, or an offline `StorageAdapter` such as `expoSqliteStorage` from
  `@freecorps/ember-offline/expo-sqlite`) and `connectivity` (`createExpoConnectivity()` by default; sockets close
  `backgroundGraceMs`, 15 s by default, after the app goes to the background and resume on foreground). With an
  `EmberAuthClient` as `auth` the client follows its sign-in/sign-out by itself (`bindEmberAuth`, undone by `close()`).
  Signed out is `setAuth(undefined)`, which also empties the snapshot cache. A sign-in while another user is signed in (or
  one that is not known yet) is given with `otherPerson`: nothing of that one is shown while the new token is asked for. A
  binding of your own that comes back with `{ initial: true }` does the same for a sign-in that it missed. At a sign-in the
  listeners of `onIdentityChange` run before those of `subscribe`, and at a sign-out after them, so that the screen can
  go before its queries have nobody. A SecureStore that cannot be read is not
  signed out: the state stays `loading`, with the store's `error` in it (`getState()`, `useEmberAuthToken()`), while it is
  read again, every 30 s at last. `fetchToken()` rejects until then. An app that gets `isLoading` with an `error` can show
  its sign-in screen: a sign-in and `signOut()` both end it. A sign-in that cannot be stored
  rejects and changes nothing: it is still not known, still nobody, or still who was signed in.
  Until NetInfo's first answer the network is taken as online (the cold start connects at once); after it,
  `isOnline()` is what NetInfo last said.
- Redirects are not answers, in both clients: `url` has to be the final address (`AuthError` with `code: "REDIRECTED"`
  and `status: 0`; "Redirects" in `@freecorps/ember-client`'s README). Such an error never signs the user out, whatever
  the other address answered. So a call of `request()` takes no `callbackURL`, which Better Auth answers with one. React
  Native's own `fetch` follows a redirect before this package can tell: another address's session is not taken, but a 307
  or a 308 has brought it the password or the session token. Expo's `fetch` does not follow.
- `createEmberAuthClient({ url })` / `EmberAuthClient`: `signUpEmail`, `signInEmail`, `signOut`, `getSession`,
  `fetchToken` (short JWTs minted from the stored session), `subscribe` / `getState`; `bindEmberAuth(client, auth)`.
  Concurrent `getSession()` calls share one `/get-session`, and a `fetchToken()` made meanwhile (the app start) waits
  for it and takes the JWT Better Auth sends in `set-auth-jwt` instead of calling `/token` too (only while the session
  the request was sent with is still the current one). Binding the same client and auth client twice (`createEmberClient`
  plus `useEmberAuthToken`) calls `setAuth` once per change. `request(path, init)` calls any Better Auth endpoint; a
  2xx answer that re-issues the signed-in session (`change-password` with `revokeOtherSessions`: a new token in
  `set-auth-token`, naming the same user) is adopted in place: the new token is stored, the held grant dropped, and no
  identity change fires, so sockets and queries stay as they are. Another user's session, a same-value slide or a late
  answer for a session signed out meanwhile changes nothing; a device that has not learned its user yet (no
  `getSession()` or JWT since launch) keeps its token.
- `useEmberAuthToken(authClient)`: `isLoading`, `isAuthenticated` and the auth state for React.
- `registerForPush(options?)`: asks for permission, registers Android channels and notification categories, and returns
  `{ status: "granted", token, provider: "expo" | "apns" | "fcm", platform, environment?, publicKey? }`, `denied`
  or `unsupported`. `pushEnvironment()` is the build's APNs environment (recorded by the `@freecorps/ember-expo-push` config plugin).
- A 429 of an auth endpoint is an `AuthError` with `rateLimited: true` (`isRateLimited(e)` tells it) and, when the answer
  says it, `data.retryAfterMs`. Its `code` is the answer's, or `HTTP_429`. It never signs the user out, and `EmberClient` asks for a token again
  only when that time is over.
- Storage helpers: `AsyncStoragePendingStorage` (a key per mutation; a write made on a start with no network is of who was
  signed in last on that phone), `secureTokenStore`, `memoryTokenStore`, `keyValueTokenStore`,
  `defaultTokenStore`.

Sending pushes is `@freecorps/ember-push` (server side); decrypting end-to-end encrypted pushes on the device is
`@freecorps/ember-expo-push`.

Contracts: [`docs/design/contracts.md`](https://github.com/freecorps/ember/blob/main/docs/design/contracts.md),
"Auth" and "Direct and E2E push".

License: MIT.
