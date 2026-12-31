/*
 * A stand-in for FSUIPC, for testing the bridge (bridge/fsuipc-bridge.cs)
 * where there is no Windows: test/fsuipc-windows.test.ts builds it and runs it
 * under Wine (npm run check:windows). It is a Windows program and uses Windows'
 * own calls, so what the bridge does with them is really tried.
 *
 * It has what a client of FSUIPC meets: the hidden window of the class
 * UIPCMAIN, the registered message "FSASMLIB:IPC", the shared memory whose
 * name comes as an atom, requests to read and to write one behind the other
 * in it, and the table of 65,536 bytes. It was written from the description of
 * that protocol, not from the
 * bridge. Like FSUIPC 5 to 7 it is a 64-bit program.
 *
 * What is in the table it is told on its standard input, one line each:
 *
 *   set 0560 0011223344556677   put these bytes there
 *   busy 5000                   answer nothing for so many milliseconds
 *   round nearest               make whole degrees of a heading in this way (or: down)
 *   refuse 1                    refuse every request (0: answer again)
 *   leave 5000                  give no answer to requests to read there, and say that all is well (0: answer them all)
 *   atoms                       say how many names of clients Windows has
 *   quit                        close the window and end
 *
 * It says on its standard output what is done to it:
 *
 *   ready                       the window is there
 *   client 1A4 1                a program came with its own number and that of its shared memory
 *   bug 123                     the heading bug was set, by either way, to so many degrees
 *   write 0BD0 4                another value was set, and how many bytes it has
 *   atoms 1                     the answer to `atoms`
 *   bad ...                     a request that FSUIPC would not understand
 */

#include <windows.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* A request to read: its kind (1), where in the table, how many bytes, and a number that is the client's own; then room for the bytes. */
#define READ_HEADER 16
/* A request to write: its kind (2), where, how many bytes; then the bytes. */
#define WRITE_HEADER 12

static unsigned char table[0x10000];
static CRITICAL_SECTION guard;
static UINT message;
static HWND window;
static volatile LONG busy_ms;
static volatile LONG refuse;
static volatile LONG round_nearest;
static volatile LONG left_alone;
static ATOM last_atom;

static void say(const char *text)
{
  printf("%s\n", text);
  fflush(stdout);
}

static void set_bug(int degrees)
{
  char line[40];
  uint16_t parts;
  degrees %= 360;
  if (degrees < 0) degrees += 360;
  parts = (uint16_t)(degrees * 65536 / 360);
  memcpy(table + 0x07CC, &parts, 2);
  snprintf(line, sizeof line, "bug %d", degrees);
  say(line);
}

static int read_request(unsigned char *at, uint32_t offset, uint32_t size)
{
  if (offset > 0xFFFF || size > 0x10000 - offset) return 0;
  if (left_alone == 0 || offset != (uint32_t)left_alone) memcpy(at + READ_HEADER, table + offset, size);
  return 1;
}

/* Windows keeps the name that a client gives it for as long as nobody takes it back, also when the client has ended. */
static void count_atoms(void)
{
  char name[MAX_PATH], line[40];
  int count = 0;
  unsigned atom;
  for (atom = 0xC000; atom <= 0xFFFF; atom++) {
    if (GlobalGetAtomNameA((ATOM)atom, name, sizeof name) && strncmp(name, "FSASMLIB:IPC:", 13) == 0) count++;
  }
  snprintf(line, sizeof line, "atoms %d", count);
  say(line);
}

static int write_request(const unsigned char *at, uint32_t offset, uint32_t size)
{
  const unsigned char *data = at + WRITE_HEADER;
  char line[60];
  if (offset > 0xFFFF || size > 0x10000 - offset) return 0;
  if (offset == 0x07CC && size == 2) {
    uint16_t parts;
    double degrees;
    memcpy(&parts, data, 2);
    degrees = parts * 360.0 / 65536.0;
    set_bug(round_nearest ? (int)floor(degrees + 0.5) : (int)degrees);
    return 1;
  }
  if (offset == 0x3110 && size == 8) {
    int32_t control, value;
    memcpy(&control, data, 4);
    memcpy(&value, data + 4, 4);
    if (control == 66042) set_bug(value);
    else {
      snprintf(line, sizeof line, "control %d %d", (int)control, (int)value);
      say(line);
    }
    return 1;
  }
  memcpy(table + offset, data, size);
  snprintf(line, sizeof line, "write %04X %u", (unsigned)offset, (unsigned)size);
  say(line);
  return 1;
}

static LRESULT serve(WPARAM wparam, LPARAM lparam)
{
  char name[MAX_PATH];
  unsigned pid = 0, number = 0;
  HANDLE map;
  unsigned char *view, *at, *end;
  MEMORY_BASIC_INFORMATION about;
  LRESULT done = 0;
  char line[MAX_PATH + 40];

  if (refuse) return 0;
  if (!GlobalGetAtomNameA((ATOM)wparam, name, sizeof name) || sscanf(name, "FSASMLIB:IPC:%X:%X", &pid, &number) != 2) {
    say("bad atom");
    return 0;
  }
  if ((ATOM)wparam != last_atom) {
    last_atom = (ATOM)wparam;
    snprintf(line, sizeof line, "client %X %u", pid, number);
    say(line);
  }
  map = OpenFileMappingA(FILE_MAP_WRITE, FALSE, name);
  if (!map) {
    say("bad mapping");
    return 0;
  }
  view = MapViewOfFile(map, FILE_MAP_WRITE, 0, 0, 0);
  if (!view || !VirtualQuery(view, &about, sizeof about)) {
    say("bad view");
    CloseHandle(map);
    return 0;
  }
  end = view + about.RegionSize;
  at = view + lparam;
  EnterCriticalSection(&guard);
  for (;;) {
    uint32_t head[3];
    if (at + 4 > end) break;
    memcpy(head, at, 4);
    if (head[0] == 0) {
      done = 1; /* the end of the requests: all is well */
      break;
    }
    if (at + 12 > end) break;
    memcpy(head, at, 12);
    if (head[0] == 1 && at + READ_HEADER + (size_t)head[2] <= end && read_request(at, head[1], head[2])) at += READ_HEADER + head[2];
    else if (head[0] == 2 && at + WRITE_HEADER + (size_t)head[2] <= end && write_request(at, head[1], head[2])) at += WRITE_HEADER + head[2];
    else {
      snprintf(line, sizeof line, "bad request %u %X %u", (unsigned)head[0], (unsigned)head[1], (unsigned)head[2]);
      say(line);
      break;
    }
  }
  LeaveCriticalSection(&guard);
  UnmapViewOfFile(view);
  CloseHandle(map);
  return done;
}

static LRESULT CALLBACK on_message(HWND hwnd, UINT kind, WPARAM wparam, LPARAM lparam)
{
  if (kind == message && message != 0) return serve(wparam, lparam);
  if (kind == WM_APP) {
    /* A simulator that loads does not look at its messages. */
    LONG ms = InterlockedExchange(&busy_ms, 0);
    say("busy");
    Sleep((DWORD)ms);
    say("free");
    return 0;
  }
  if (kind == WM_DESTROY) {
    PostQuitMessage(0);
    return 0;
  }
  return DefWindowProcA(hwnd, kind, wparam, lparam);
}

static int digit(char c)
{
  return c >= '0' && c <= '9' ? c - '0' : c >= 'A' && c <= 'F' ? c - 'A' + 10 : c >= 'a' && c <= 'f' ? c - 'a' + 10 : -1;
}

static DWORD WINAPI listen_to_input(void *unused)
{
  static char line[0x8000];
  (void)unused;
  while (fgets(line, sizeof line, stdin)) {
    unsigned offset;
    int skip = 0;
    if (sscanf(line, "set %x %n", &offset, &skip) == 1 && skip > 0 && offset < 0x10000) {
      const char *hex = line + skip;
      EnterCriticalSection(&guard);
      while (digit(hex[0]) >= 0 && digit(hex[1]) >= 0 && offset < 0x10000) {
        table[offset++] = (unsigned char)(digit(hex[0]) * 16 + digit(hex[1]));
        hex += 2;
      }
      LeaveCriticalSection(&guard);
    } else if (strncmp(line, "busy ", 5) == 0) {
      InterlockedExchange(&busy_ms, atoi(line + 5));
      PostMessageA(window, WM_APP, 0, 0);
    } else if (strncmp(line, "round ", 6) == 0) {
      InterlockedExchange(&round_nearest, strncmp(line + 6, "nearest", 7) == 0);
    } else if (strncmp(line, "refuse ", 7) == 0) {
      InterlockedExchange(&refuse, atoi(line + 7));
    } else if (sscanf(line, "leave %x", &offset) == 1) {
      InterlockedExchange(&left_alone, (LONG)offset);
    } else if (strncmp(line, "atoms", 5) == 0) {
      count_atoms();
    } else if (strncmp(line, "quit", 4) == 0) {
      break;
    }
  }
  PostMessageA(window, WM_CLOSE, 0, 0);
  return 0;
}

int main(int argc, char **argv)
{
  /* Another class of window: that of WideClient, or of a simulator without FSUIPC. */
  const char *class_name = argc > 1 ? argv[1] : "UIPCMAIN";
  WNDCLASSA about;
  MSG next;

  InitializeCriticalSection(&guard);
  message = RegisterWindowMessageA("FSASMLIB:IPC");
  memset(&about, 0, sizeof about);
  about.lpfnWndProc = on_message;
  about.hInstance = GetModuleHandleA(NULL);
  about.lpszClassName = class_name;
  if (!RegisterClassA(&about)) return 1;
  window = CreateWindowExA(0, class_name, "stand-in", WS_POPUP, 0, 0, 0, 0, NULL, NULL, about.hInstance, NULL);
  if (!window) return 2;
  CloseHandle(CreateThread(NULL, 0, listen_to_input, NULL, 0, NULL));
  say("ready");
  while (GetMessageA(&next, NULL, 0, 0) > 0) {
    TranslateMessage(&next);
    DispatchMessageA(&next);
  }
  return 0;
}
