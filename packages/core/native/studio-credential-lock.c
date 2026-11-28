/*
 * studio-credential-lock: hold Roblox Studio's sign-in locks while a caller
 * stops a Studio process.
 *
 * Every Studio on a host (or in a Wine prefix) signs in with one stored OAuth
 * credential that Roblox rotates on each token refresh. Studio serializes the
 * refresh across processes with named mutexes and stores the replacement
 * before releasing them. A Studio terminated inside that window loses the only
 * valid credential, and every Studio sharing it is signed out. A caller that
 * holds these mutexes while it stops a Studio knows no refresh is in flight.
 *
 * Usage: studio-credential-lock <wait-ms> <hold-ms> <lock>...
 *
 * Takes each named mutex in order, waiting at most <wait-ms> in total. Then
 * writes "held\n" and keeps them until stdin delivers a newline or closes, or
 * until <hold-ms> elapses, then releases them and writes "released\n".
 * Exit codes: 0 released, 64 usage, 70 a lock could not be opened or waited
 * on, 75 a lock stayed held for <wait-ms> ("timeout\n" is written), 76 the
 * caller held the locks past <hold-ms> (the process exits and Windows releases
 * them as abandoned, which Studio treats as acquired).
 *
 * Runs natively on Windows and under Wine, where the mutexes live in the
 * prefix's wineserver; launch it with the same WINEPREFIX as Studio.
 */

#include <windows.h>

#define MAX_LOCKS 8

static void say(const char *line) {
	DWORD length = 0;
	DWORD written;
	while (line[length] != '\0') length++;
	WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), line, length, &written, NULL);
}

static int parse_ms(const wchar_t *text, DWORD *out) {
	unsigned long long value = 0;
	if (*text == L'\0') return 0;
	for (; *text != L'\0'; text++) {
		if (*text < L'0' || *text > L'9') return 0;
		value = value * 10 + (unsigned long long)(*text - L'0');
		if (value > 0x7fffffffULL) return 0;
	}
	*out = (DWORD)value;
	return 1;
}

static DWORD WINAPI hold_limit(LPVOID parameter) {
	Sleep((DWORD)(ULONG_PTR)parameter);
	say("expired\n");
	ExitProcess(76);
	return 0;
}

int wmain(int argc, wchar_t **argv) {
	DWORD wait_ms;
	DWORD hold_ms;
	HANDLE held[MAX_LOCKS];
	int count = 0;
	int status = 0;
	ULONGLONG deadline;
	int index;

	if (argc < 4 || argc - 3 > MAX_LOCKS || !parse_ms(argv[1], &wait_ms) || !parse_ms(argv[2], &hold_ms)) {
		say("usage: studio-credential-lock <wait-ms> <hold-ms> <lock>...\n");
		return 64;
	}

	deadline = GetTickCount64() + wait_ms;
	for (index = 3; index < argc; index++) {
		HANDLE lock = CreateMutexW(NULL, FALSE, argv[index]);
		ULONGLONG now;
		DWORD result;
		if (lock == NULL) {
			say("error\n");
			status = 70;
			break;
		}
		now = GetTickCount64();
		result = WaitForSingleObject(lock, now >= deadline ? 0 : (DWORD)(deadline - now));
		if (result == WAIT_OBJECT_0 || result == WAIT_ABANDONED) {
			held[count++] = lock;
			continue;
		}
		CloseHandle(lock);
		say(result == WAIT_TIMEOUT ? "timeout\n" : "error\n");
		status = result == WAIT_TIMEOUT ? 75 : 70;
		break;
	}

	if (status == 0) {
		HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
		HANDLE limit = CreateThread(NULL, 0, hold_limit, (LPVOID)(ULONG_PTR)hold_ms, 0, NULL);
		char byte;
		DWORD read;
		if (limit != NULL) CloseHandle(limit);
		say("held\n");
		while (ReadFile(input, &byte, 1, &read, NULL) && read == 1 && byte != '\n') {
		}
	}

	/* Mutexes belong to the thread that acquired them: this one. */
	for (index = count - 1; index >= 0; index--) {
		ReleaseMutex(held[index]);
		CloseHandle(held[index]);
	}
	if (status == 0) say("released\n");
	return status;
}
