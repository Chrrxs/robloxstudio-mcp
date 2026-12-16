// Compiled together with the worker broker and the profile supervisor. Keep
// the names and order in sync with packages/core/src/studio-credential-lock.ts.
// No sign-in data is read. Unlike a login log scan, these locks also cover
// refreshes started by an already running Studio or a playtest child.
namespace StudioCleanup {
    using System;
    using System.Diagnostics;
    using System.Security.AccessControl;
    using System.Threading;

    internal sealed class CredentialGuard : IDisposable {
        private static readonly string[] Names = {
            "www.roblox.com-RefreshingAccessTokenMutex-Studio",
            "www.roblox.com-oauth2RefreshToken-Studio"
        };
        private readonly Mutex[] held = new Mutex[Names.Length];

        private const int WaitMs = 30000;
        private static Mutex Open(string name) {
            try { return new Mutex(false, name); }
            catch (UnauthorizedAccessException) {
                // The outer supervisor and Studio can have different SIDs.
                // Request only wait + release. Never change an existing ACL.
                return Mutex.OpenExisting(name, MutexRights.Synchronize | MutexRights.Modify);
            }
        }

        private bool TryEnter(Stopwatch clock) {
            for (int i = 0; i < Names.Length; ++i) {
                var mutex = Open(Names[i]);
                try {
                    try {
                        if (!mutex.WaitOne((int)Math.Max(0, WaitMs - clock.ElapsedMilliseconds))) return false;
                    } catch (AbandonedMutexException) { /* WaitOne granted ownership. */ }
                    held[i] = mutex;
                } finally {
                    if (held[i] == null) mutex.Dispose();
                }
            }
            return true;
        }

        // Both job types deliberately have no kill-on-close flag. If we
        // can't establish exclusion, closing their handles must be harmless.
        public static CredentialGuard Enter(Func<bool> empty) {
            var clock = Stopwatch.StartNew();
            while (!empty()) {
                var guard = new CredentialGuard();
                bool acquired = false;
                try {
                    acquired = guard.TryEnter(clock);
                    if (acquired) return guard;
                } catch (WaitHandleCannotBeOpenedException error) {
                    throw new InvalidOperationException("Cannot acquire Studio sign-in locks; refusing to terminate the job.", error);
                } catch (UnauthorizedAccessException) {
                    // A refresh under the other Windows account can own a
                    // session-local mutex that this account cannot open yet.
                } finally {
                    if (!acquired) guard.Dispose();
                }
                if (clock.ElapsedMilliseconds >= WaitMs) {
                    if (empty()) return null;
                    throw new TimeoutException("Cannot acquire Studio sign-in locks; refusing to terminate the job during a possible credential refresh.");
                }
                Thread.Sleep(100);
            }
            return null;
        }

        public void Dispose() {
            for (int i = held.Length - 1; i >= 0; --i) {
                if (held[i] == null) continue;
                held[i].ReleaseMutex();
                held[i].Dispose();
                held[i] = null;
            }
        }
    }
}
