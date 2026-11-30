import { initializeApp, getApps } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json' with { type: 'json' };

export const GOOGLE_DRIVE_SCOPES = [
  'https://www.googleapis.com/auth/drive.readonly',
] as const;

const app = getApps().length ? getApps()[0] : initializeApp(firebaseConfig);
export const auth = getAuth(app);

export const googleAuthProvider = new GoogleAuthProvider();
for (const scope of GOOGLE_DRIVE_SCOPES) {
  googleAuthProvider.addScope(scope);
}
googleAuthProvider.setCustomParameters({
  prompt: 'select_account',
});

// Access token is stored strictly in memory — never in localStorage or sessionStorage.
let cachedDriveAccessToken: string | null = null;
let isSigningIn = false;

export function getCachedDriveAccessToken(): string | null {
  return cachedDriveAccessToken;
}

export function initFirebaseAuthListener(
  onUser: (user: User | null, driveAccessToken: string | null) => void
) {
  return onAuthStateChanged(auth, (user) => {
    if (!user) {
      cachedDriveAccessToken = null;
      onUser(null, null);
      return;
    }
    if (!isSigningIn) {
      onUser(user, cachedDriveAccessToken);
    }
  });
}

export async function signInWithGoogleDrive(): Promise<{
  user: User;
  idToken: string;
  driveAccessToken: string | null;
}> {
  isSigningIn = true;
  try {
    const result = await signInWithPopup(auth, googleAuthProvider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    const driveAccessToken = credential?.accessToken ?? null;
    cachedDriveAccessToken = driveAccessToken;
    const idToken = await result.user.getIdToken();
    return {
      user: result.user,
      idToken,
      driveAccessToken,
    };
  } finally {
    isSigningIn = false;
  }
}

export async function signOutGoogle(): Promise<void> {
  cachedDriveAccessToken = null;
  await auth.signOut();
}
