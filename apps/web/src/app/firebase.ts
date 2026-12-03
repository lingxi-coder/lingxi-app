import { initializeApp, getApps } from 'firebase/app';
import { browserLocalPersistence, browserSessionPersistence, connectAuthEmulator, getAuth, indexedDBLocalPersistence, initializeAuth, onAuthStateChanged } from 'firebase/auth';
import { setSessionHint } from './sessionHint';
import { emulator, webFirebaseConfig } from './firebaseConfig';

// Shared by the admin console and Remote Control: both sign in against the same
// Firebase app, so a session started on one page is visible to the other.
const app = getApps().find((entry) => entry.name === 'lingxi-web') ?? initializeApp(webFirebaseConfig, 'lingxi-web');

// `getAuth` registers the popup/redirect resolver, and with it the SDK may load
// Google's sign-in frame on startup. The Remote Control pages run under a strict
// Content-Security-Policy (`firebase.json`) that allows neither, so there the
// auth object is created without the resolver, with the same persistence and
// storage keys, and only reads the signed-in user. Signing in happens on
// `/login/remote`, a separate document.
const strictDocument = typeof location !== 'undefined' && /^\/remote(\/|$)/iu.test(location.pathname);
export const auth = strictDocument
  ? initializeAuth(app, { persistence: [indexedDBLocalPersistence, browserLocalPersistence, browserSessionPersistence] })
  : getAuth(app);
if (emulator) connectAuthEmulator(auth, emulator, { disableWarnings: true });
// Every page that signs in or out imports this module, so the landing page's session hint follows them all.
onAuthStateChanged(auth, user => setSessionHint(!!user));
