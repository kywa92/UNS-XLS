// The UNS-XLS bridge to FSUIPC.
//
// FSUIPC (by Pete and John Dowson) lets other programs read and set values of
// Prepar3D, FSX and Microsoft Flight Simulator. It talks only to programs on
// its own computer, and only through calls of Windows. This small program
// makes those calls for UNS-XLS and passes the answers on over a TCP
// connection, so that UNS-XLS can run beside the simulator or on another
// computer of the same network.
//
// You do not have to build anything: Windows has a compiler for this file.
//   - On the simulator PC itself UNS-XLS starts it, and ends it, by itself.
//   - For UNS-XLS on another computer, double-click fsuipc-bridge.cmd here.
//
// What it lets through. Reading: any value of FSUIPC. Setting: the heading bug
// of the autopilot, and nothing else (see `MayWrite`). So whoever reaches the
// bridge over the network can look at the flight and turn the heading bug, and
// cannot do anything else to the simulator. Connections from outside the home
// network are turned away, and so is whoever does not speak its language, such
// as a web browser.
//
// How UNS-XLS talks to it (PROTOCOL.md, section 9): lines of plain text, one
// question and one answer at a time. What the values mean, UNS-XLS knows; this
// program does not.
//
// The language is C# as it was in 2012 (version 5): that is what the compiler
// in every Windows 10 and 11 understands. It uses mscorlib.dll and System.dll only.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace UnsXls
{
    /// <summary>One value to read or to set: where it is in FSUIPC's table, and how many bytes it has.</summary>
    internal sealed class Item
    {
        public int Offset;
        public int Size;
        /// <summary>The bytes to set. Null for a value that is read.</summary>
        public byte[] Data;
    }

    /// <summary>Why FSUIPC gave no answer, in one word that UNS-XLS knows.</summary>
    internal sealed class NoAnswer : Exception
    {
        public readonly string Word;

        public NoAnswer(string word) : base(word)
        {
            Word = word;
        }
    }

    /// <summary>
    /// The connection to FSUIPC on this computer, as its author describes it for programs of any kind:
    /// the questions are written into a piece of memory that both programs can see, and a message to
    /// FSUIPC's window says that they are there. FSUIPC writes its answers into the same memory.
    /// </summary>
    internal sealed class Fsuipc
    {
        private const string MessageName = "FSASMLIB:IPC";
        /// <summary>The window of FSUIPC, and the one that WideClient shows in its place on a networked computer.</summary>
        private const string FsuipcWindow = "UIPCMAIN";
        private const string WideClientWindow = "FS98MAIN";
        private const int ReadRequest = 1;
        private const int WriteRequest = 2;
        /// <summary>
        /// What stands in front of the bytes of a value: four numbers of four bytes to read one, three to set one. (There is a second
        /// form of the first, number 4, for C programs of 64 bits. Every FSUIPC knows this one, from any program.)
        /// </summary>
        private const int ReadHeader = 16;
        private const int WriteHeader = 12;
        private const int MapSize = 0x7F00 + 256;
        /// <summary>The most that fits into one question, headers and answers together.</summary>
        public const int MostBytes = 0x7F00;
        private const uint TimeoutMs = 2000;
        private const uint PingMs = 250;

        private const uint PageReadWrite = 4;
        private const uint FileMapWrite = 2;
        private const uint SmtoBlock = 1;
        private const uint SmtoAbortIfHung = 2;
        private const int ErrorAccessDenied = 5;
        private const int ErrorInvalidWindow = 1400;
        private static readonly IntPtr PagingFile = new IntPtr(-1);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string className, string title);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint RegisterWindowMessage(string name);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr wParam, IntPtr lParam, uint flags, uint timeoutMs, out IntPtr result);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool IsWindow(IntPtr window);

        [DllImport("kernel32.dll")]
        private static extern void SetLastError(uint error);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern ushort GlobalAddAtom(string name);

        [DllImport("kernel32.dll")]
        private static extern ushort GlobalDeleteAtom(ushort atom);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateFileMapping(IntPtr file, IntPtr security, uint protection, uint sizeHigh, uint sizeLow, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr MapViewOfFile(IntPtr map, uint access, uint offsetHigh, uint offsetLow, UIntPtr bytes);

        [DllImport("kernel32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool UnmapViewOfFile(IntPtr view);

        [DllImport("kernel32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool CloseHandle(IntPtr handle);

        /// <summary>
        /// Give everything back. Windows keeps a global atom for as long as it runs, also when the program that made it has
        /// ended, and has room for some sixteen thousand of them in all.
        /// </summary>
        public void LetGo()
        {
            lock (turn) Close();
        }

        /// <summary>One question at a time, whoever asks.</summary>
        private readonly object turn = new object();
        private int opened;
        private uint message;
        private IntPtr window = IntPtr.Zero;
        private bool isWideClient;
        private ushort atom;
        private IntPtr map = IntPtr.Zero;
        private IntPtr view = IntPtr.Zero;
        /// <summary>The last question was not answered in time: the simulator is busy, and is not asked again before it answers a knock.</summary>
        private bool wasSilent;

        /// <summary>Read and set values, all of them in one call. The values read are returned one behind the other.</summary>
        public byte[] Process(IList<Item> items)
        {
            lock (turn)
            {
                Open();
                if (wasSilent && !Knock()) throw new NoAnswer("timeout");
                wasSilent = false;
                Write(items);
                Send();
                return Answers(items);
            }
        }

        /// <summary>How many bytes of the shared memory a value takes.</summary>
        public static int Room(int size, bool write)
        {
            return (write ? WriteHeader : ReadHeader) + size;
        }

        private void Open()
        {
            if (window != IntPtr.Zero && !IsWindow(window)) Close();
            if (window != IntPtr.Zero) return;
            isWideClient = false;
            IntPtr found = FindWindowEx(IntPtr.Zero, IntPtr.Zero, FsuipcWindow, null);
            if (found == IntPtr.Zero)
            {
                // A simulator without FSUIPC shows a window of this class too. It then takes no question.
                found = FindWindowEx(IntPtr.Zero, IntPtr.Zero, WideClientWindow, null);
                isWideClient = true;
            }
            if (found == IntPtr.Zero) throw new NoAnswer("no-fsuipc");
            if (message == 0) message = RegisterWindowMessage(MessageName);
            if (message == 0) throw new NoAnswer("failed");
            window = found;
            wasSilent = false;
            try
            {
                OpenMemory();
            }
            catch (NoAnswer)
            {
                Close();
                throw;
            }
        }

        /// <summary>The shared memory. Its name is handed to FSUIPC as an atom, and has this program's number in it, which FSUIPC writes to its log.</summary>
        private void OpenMemory()
        {
            opened++;
            string name = string.Format(CultureInfo.InvariantCulture, "{0}:{1:X}:{2:X}", MessageName, System.Diagnostics.Process.GetCurrentProcess().Id, opened);
            atom = GlobalAddAtom(name);
            if (atom == 0) throw new NoAnswer("failed");
            map = CreateFileMapping(PagingFile, IntPtr.Zero, PageReadWrite, 0, MapSize, name);
            if (map == IntPtr.Zero) throw new NoAnswer("failed");
            view = MapViewOfFile(map, FileMapWrite, 0, 0, UIntPtr.Zero);
            if (view == IntPtr.Zero) throw new NoAnswer("failed");
        }

        private void CloseMemory()
        {
            GiveBack(view, map, atom);
            view = IntPtr.Zero;
            map = IntPtr.Zero;
            atom = 0;
        }

        private static void GiveBack(IntPtr view, IntPtr map, ushort atom)
        {
            if (view != IntPtr.Zero) UnmapViewOfFile(view);
            if (map != IntPtr.Zero) CloseHandle(map);
            if (atom != 0) GlobalDeleteAtom(atom);
        }

        private void Close()
        {
            CloseMemory();
            window = IntPtr.Zero;
        }

        /// <summary>Does the simulator answer at all? A message that asks for nothing.</summary>
        private bool Knock()
        {
            IntPtr result;
            return SendMessageTimeout(window, 0, IntPtr.Zero, IntPtr.Zero, SmtoAbortIfHung, PingMs, out result) != IntPtr.Zero;
        }

        private void Write(IList<Item> items)
        {
            int at = 0;
            foreach (Item item in items)
            {
                bool write = item.Data != null;
                Marshal.WriteInt32(view, at, write ? WriteRequest : ReadRequest);
                Marshal.WriteInt32(view, at + 4, item.Offset);
                Marshal.WriteInt32(view, at + 8, item.Size);
                if (write)
                {
                    Marshal.Copy(item.Data, 0, IntPtr.Add(view, at + WriteHeader), item.Size);
                }
                else
                {
                    // Where a C program would have the value put. FSUIPC does not look at it.
                    Marshal.WriteInt32(view, at + 12, 0);
                    // Nought, so that a value that FSUIPC leaves alone is not the answer to an earlier question.
                    for (int i = 0; i < item.Size; i++) Marshal.WriteByte(view, at + ReadHeader + i, 0);
                }
                at += Room(item.Size, write);
            }
            Marshal.WriteInt32(view, at, 0);
        }

        private void Send()
        {
            IntPtr result;
            // So that the reason for a failure is this call's, and not one from before.
            SetLastError(0);
            IntPtr sent = SendMessageTimeout(window, message, new IntPtr(atom), IntPtr.Zero, SmtoBlock, TimeoutMs, out result);
            if (sent == IntPtr.Zero)
            {
                int error = Marshal.GetLastWin32Error();
                if (error == ErrorAccessDenied)
                {
                    // Windows keeps the message from a program that was started as administrator when this one was not.
                    throw new NoAnswer("refused");
                }
                if (error == ErrorInvalidWindow || !IsWindow(window))
                {
                    Close();
                    throw new NoAnswer("no-fsuipc");
                }
                // The simulator is busy (it loads, say) and may still come to this question later. The next one goes into new
                // memory under a new name, so that it is never taken for this one. The old name is given back only after that:
                // Windows would give its number to the new one.
                wasSilent = true;
                IntPtr oldView = view;
                IntPtr oldMap = map;
                ushort oldAtom = atom;
                view = IntPtr.Zero;
                map = IntPtr.Zero;
                atom = 0;
                try
                {
                    OpenMemory();
                }
                catch (NoAnswer)
                {
                    Close();
                }
                GiveBack(oldView, oldMap, oldAtom);
                throw new NoAnswer("timeout");
            }
            if (result.ToInt64() != 1)
            {
                bool wide = isWideClient;
                Close();
                throw new NoAnswer(wide ? "no-fsuipc-inside" : "failed");
            }
        }

        private byte[] Answers(IList<Item> items)
        {
            int total = 0;
            foreach (Item item in items) if (item.Data == null) total += item.Size;
            byte[] answers = new byte[total];
            int at = 0;
            int filled = 0;
            foreach (Item item in items)
            {
                bool write = item.Data != null;
                if (!write)
                {
                    Marshal.Copy(IntPtr.Add(view, at + ReadHeader), answers, filled, item.Size);
                    filled += item.Size;
                }
                at += Room(item.Size, write);
            }
            return answers;
        }
    }

    /// <summary>The bridge: it listens for UNS-XLS, and passes its questions on to FSUIPC.</summary>
    public static class FsuipcBridge
    {
        /// <summary>The version of the language the two programs speak with each other.</summary>
        private const int Version = 1;
        /// <summary>Where the bridge listens when it is started by hand.</summary>
        private const int UsualPort = 18507;
        private const int LongestLine = 4096;
        private const int MostItems = 128;
        private const int MostClients = 4;
        /// <summary>A UNS-XLS that says nothing for this long is gone. It asks something every second or two as long as it is there.</summary>
        private const int SilentMs = 30000;
        /// <summary>Started by UNS-XLS, the bridge ends if UNS-XLS does not come within this time.</summary>
        private const int NobodyCameMs = 30000;

        /// <summary>The heading bug in FSUIPC's table, and the place through which one of the simulator's controls is sent.</summary>
        private const int HeadingBug = 0x07CC;
        private const int SendControl = 0x3110;
        /// <summary>The simulator's control that sets the heading bug (HEADING_BUG_SET). It takes whole degrees.</summary>
        private const int HeadingBugSet = 66042;
        private const int MostDegrees = 360;
        /// <summary>
        /// From one question to the next on a connection at the least. UNS-XLS asks some twenty times a second; in Prepar3D it is the
        /// simulator itself that has to answer, and nobody is to keep it from flying.
        /// </summary>
        private const int LeastPauseMs = 5;

        private static readonly Fsuipc Sim = new Fsuipc();
        private static int clients;
        /// <summary>What is to be written into the window, and what was last written there of FSUIPC.</summary>
        private static readonly List<string> Screen = new List<string>();
        private const int MostWaiting = 200;
        private static bool writing;
        private static string lastHeard = "";

        /// <summary>
        /// Run the bridge until it is closed. `--once`: for one UNS-XLS on this computer, and end with it. `--network`:
        /// for UNS-XLS on other computers. `--port=N`: listen there (0: wherever there is room).
        /// </summary>
        public static int Run(string[] args)
        {
            Thread writer = new Thread(WriteToWindow);
            writer.IsBackground = true;
            writer.Start();
            int code = Serve(args);
            // What was said last is still on its way to the window.
            for (int i = 0; i < 50 && Unwritten(); i++) Thread.Sleep(20);
            return code;
        }

        private static int Serve(string[] args)
        {
            bool once = false;
            bool network = false;
            int port = UsualPort;
            foreach (string arg in args)
            {
                if (arg == "--once") once = true;
                else if (arg == "--network") network = true;
                else if (arg.StartsWith("--port=", StringComparison.Ordinal) && int.TryParse(arg.Substring(7), NumberStyles.None, CultureInfo.InvariantCulture, out port) && port <= 65535) continue;
                else
                {
                    Say("This is not something the bridge knows: " + arg);
                    return 2;
                }
            }

            TcpListener listener = new TcpListener(network ? IPAddress.Any : IPAddress.Loopback, port);
            try
            {
                listener.Start(MostClients);
            }
            catch (SocketException error)
            {
                Say(error.SocketErrorCode == SocketError.AddressAlreadyInUse
                    ? "Port " + port + " is in use. The bridge is running already, in another window; or it was closed a moment ago: then wait a minute, and start it again."
                    : "The bridge cannot listen on port " + port + ": " + error.Message);
                return 1;
            }
            port = ((IPEndPoint)listener.LocalEndpoint).Port;

            if (once)
            {
                // UNS-XLS reads this line, and connects there.
                Say("listening " + port);
                return ServeOne(listener);
            }
            Welcome(network, port);
            while (true)
            {
                TcpClient client;
                try
                {
                    client = listener.AcceptTcpClient();
                }
                catch (SocketException)
                {
                    // Somebody who had gone again before it was their turn. That is no reason to end.
                    Thread.Sleep(100);
                    continue;
                }
                Thread thread = new Thread(delegate() { Serve(client); });
                thread.IsBackground = true;
                thread.Start();
            }
        }

        private static int ServeOne(TcpListener listener)
        {
            Stopwatch waited = Stopwatch.StartNew();
            TcpClient client = null;
            while (client == null)
            {
                if (waited.ElapsedMilliseconds > NobodyCameMs) return 1;
                try
                {
                    if (listener.Pending()) client = listener.AcceptTcpClient();
                }
                catch (SocketException)
                {
                    // It has gone again. Perhaps it comes back.
                }
                if (client == null) Thread.Sleep(20);
            }
            listener.Stop();
            Serve(client);
            return 0;
        }

        private static void Welcome(bool network, int port)
        {
            Say("UNS-XLS bridge to FSUIPC");
            Say("");
            if (network)
            {
                Say("In UNS-XLS, on the simulator connection page, choose \"Prepar3D or MSFS, through FSUIPC\"");
                Say("and give the address of this computer:");
                Say("");
                foreach (string address in OwnAddresses()) Say("    Address  " + address + (port == UsualPort ? "" : "    Port  " + port));
                Say("");
                Say("If Windows asks whether PowerShell may be reached from the network, allow it for private networks.");
                Say("If UNS-XLS does not find the bridge, README.txt in this folder says what to look at.");
            }
            else Say("Listening on this computer only, port " + port + ".");
            Say("Leave this window open while you fly. Close it to end the bridge.");
            Say("");
        }

        /// <summary>
        /// The addresses under which others reach this computer: those of a network that leads somewhere (it has a gateway), and not
        /// those of the networks that Windows makes for virtual machines. Without one of that kind, all there are.
        /// </summary>
        private static IList<string> OwnAddresses()
        {
            List<string> leading = new List<string>();
            List<string> all = new List<string>();
            try
            {
                foreach (NetworkInterface card in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (card.OperationalStatus != OperationalStatus.Up || card.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                    IPInterfaceProperties about = card.GetIPProperties();
                    bool leads = false;
                    foreach (GatewayIPAddressInformation gateway in about.GatewayAddresses)
                    {
                        if (gateway.Address.AddressFamily == AddressFamily.InterNetwork && !gateway.Address.Equals(IPAddress.Any)) leads = true;
                    }
                    foreach (UnicastIPAddressInformation own in about.UnicastAddresses)
                    {
                        if (own.Address.AddressFamily != AddressFamily.InterNetwork || IPAddress.IsLoopback(own.Address) || !IsNear(own.Address)) continue;
                        all.Add(own.Address.ToString());
                        if (leads) leading.Add(own.Address.ToString());
                    }
                }
            }
            catch (NetworkInformationException)
            {
                // Said below.
            }
            if (leading.Count > 0) return leading;
            if (all.Count == 0) all.Add("(none found: is this computer on the network?)");
            return all;
        }

        /// <summary>An address of a home network, or of this computer: 10.x, 172.16 to 172.31, 192.168, 169.254 and 127.</summary>
        private static bool IsNear(IPAddress address)
        {
            byte[] b = address.GetAddressBytes();
            if (b.Length != 4) return false;
            return b[0] == 10 || b[0] == 127 || (b[0] == 172 && b[1] >= 16 && b[1] <= 31) || (b[0] == 192 && b[1] == 168) || (b[0] == 169 && b[1] == 254);
        }

        // ------------------------------------------------------- one UNS-XLS

        private static void Serve(TcpClient client)
        {
            string who = "?";
            try
            {
                IPAddress from = ((IPEndPoint)client.Client.RemoteEndPoint).Address;
                who = from.ToString();
                if (!IsNear(from))
                {
                    Say("Turned away: " + who + " is not on this network.");
                    return;
                }
                if (Interlocked.Increment(ref clients) > MostClients)
                {
                    Say("Turned away: " + who + ", because " + MostClients + " are connected already.");
                    Interlocked.Decrement(ref clients);
                    return;
                }
                try
                {
                    Say("UNS-XLS connected from " + who);
                    client.NoDelay = true;
                    client.ReceiveTimeout = SilentMs;
                    client.SendTimeout = SilentMs;
                    using (NetworkStream stream = client.GetStream()) Talk(stream);
                }
                finally
                {
                    // With the last of them goes what FSUIPC was asked through: the window can be closed at any moment from now on.
                    if (Interlocked.Decrement(ref clients) == 0) Sim.LetGo();
                    Say("UNS-XLS at " + who + " has gone");
                }
            }
            catch (IOException)
            {
                // The connection has ended, by whichever end.
            }
            catch (SocketException)
            {
            }
            catch (ObjectDisposedException)
            {
            }
            finally
            {
                client.Close();
            }
        }

        private static void Talk(Stream stream)
        {
            Answer(stream, "UNS-XLS-FSUIPC " + Version);
            byte[] buffer = new byte[LongestLine];
            int length = 0;
            Stopwatch sinceLast = Stopwatch.StartNew();
            while (true)
            {
                int read = stream.Read(buffer, length, buffer.Length - length);
                if (read <= 0) return;
                length += read;
                int start = 0;
                for (int i = 0; i < length; i++)
                {
                    if (buffer[i] != (byte)'\n') continue;
                    long early = LeastPauseMs - sinceLast.ElapsedMilliseconds;
                    if (early > 0) Thread.Sleep((int)early);
                    sinceLast.Reset();
                    sinceLast.Start();
                    string answer = Handle(Encoding.ASCII.GetString(buffer, start, i - start).TrimEnd('\r'));
                    Answer(stream, answer);
                    // What does not even begin like a question is not UNS-XLS. It could be a web browser, with what some page has it send:
                    // it does not get as far as a line that is a question.
                    if (answer == NoQuestion) return;
                    start = i + 1;
                }
                if (start > 0) Buffer.BlockCopy(buffer, start, buffer, 0, length - start);
                length -= start;
                // A line longer than any question: this is not UNS-XLS.
                if (length == buffer.Length) return;
            }
        }

        private static void Answer(Stream stream, string line)
        {
            byte[] bytes = Encoding.ASCII.GetBytes(line + "\n");
            stream.Write(bytes, 0, bytes.Length);
        }

        /// <summary>The answer to a line that is no question. The connection ends with it.</summary>
        private const string NoQuestion = "fail 0 bad-request";

        /// <summary>
        /// One question and its answer. `read 7 0560:8 0366:2` is answered by `data 7` and the bytes of all values, one
        /// behind the other, in hexadecimal; `write 8 07CC:5456` by `done 8`. Or `fail`, the number, and a word on why.
        /// </summary>
        private static string Handle(string line)
        {
            string[] words = line.Split(' ');
            int number;
            bool write = words[0] == "write";
            if ((!write && words[0] != "read") || words.Length < 3 || !int.TryParse(words[1], NumberStyles.None, CultureInfo.InvariantCulture, out number) || number == 0) return NoQuestion;
            if (words.Length > MostItems + 2) return "fail " + number + " bad-request";
            List<Item> items = new List<Item>();
            int room = 4;
            for (int i = 2; i < words.Length; i++)
            {
                Item item = ReadItem(words[i], write);
                if (item == null) return "fail " + number + " bad-request";
                if (write && !MayWrite(item)) return "fail " + number + " not-allowed";
                room += Fsuipc.Room(item.Size, write);
                items.Add(item);
            }
            if (room > Fsuipc.MostBytes) return "fail " + number + " bad-request";
            try
            {
                byte[] answers = Sim.Process(items);
                Heard("FSUIPC answers");
                return write ? "done " + number : "data " + number + " " + ToHex(answers);
            }
            catch (NoAnswer why)
            {
                Heard(InWords(why.Word));
                return "fail " + number + " " + why.Word;
            }
        }

        private static Item ReadItem(string word, bool write)
        {
            string[] parts = word.Split(':');
            int offset;
            if (parts.Length != 2 || !int.TryParse(parts[0], NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out offset) || offset < 0 || offset > 0xFFFF) return null;
            if (write)
            {
                byte[] data = FromHex(parts[1]);
                return data == null ? null : new Item { Offset = offset, Size = data.Length, Data = data };
            }
            int size;
            if (!int.TryParse(parts[1], NumberStyles.None, CultureInfo.InvariantCulture, out size) || size < 1 || size > 0x4000 || offset + size > 0x10000) return null;
            return new Item { Offset = offset, Size = size };
        }

        /// <summary>May this be set? The heading bug itself; and through the place for controls, the simulator's own control that sets it.</summary>
        private static bool MayWrite(Item item)
        {
            if (item.Offset == HeadingBug) return item.Size == 2;
            if (item.Offset != SendControl || item.Size != 8) return false;
            int control = BitConverter.ToInt32(item.Data, 0);
            int value = BitConverter.ToInt32(item.Data, 4);
            return control == HeadingBugSet && value >= 0 && value <= MostDegrees;
        }

        private static string ToHex(byte[] bytes)
        {
            const string digits = "0123456789ABCDEF";
            char[] text = new char[bytes.Length * 2];
            for (int i = 0; i < bytes.Length; i++)
            {
                text[2 * i] = digits[bytes[i] >> 4];
                text[2 * i + 1] = digits[bytes[i] & 15];
            }
            return new string(text);
        }

        private static byte[] FromHex(string text)
        {
            if (text.Length < 2 || text.Length > 64 || text.Length % 2 != 0) return null;
            byte[] bytes = new byte[text.Length / 2];
            for (int i = 0; i < bytes.Length; i++)
            {
                if (!byte.TryParse(text.Substring(2 * i, 2), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out bytes[i])) return null;
            }
            return bytes;
        }

        // -------------------------------------------------------- the window

        private static string InWords(string word)
        {
            switch (word)
            {
                case "no-fsuipc":
                    return "FSUIPC is not there: is the simulator running, with FSUIPC in it?";
                case "no-fsuipc-inside":
                    return "A simulator is running, but FSUIPC does not answer in it.";
                case "refused":
                    return "The simulator was started as administrator and the bridge was not, and so Windows keeps them apart. Start both in the same way.";
                case "timeout":
                    return "The simulator is busy and does not answer.";
                default:
                    return "FSUIPC did not take the question. If the bridge was started as administrator and the simulator was not: start both in the same way.";
            }
        }

        /// <summary>How FSUIPC is doing: said when it changes, and not with every question.</summary>
        private static void Heard(string text)
        {
            lock (Screen)
            {
                if (text == lastHeard) return;
                lastHeard = text;
            }
            Say(text);
        }

        /// <summary>
        /// Say something in the window. It is only put down here, and written by a thread of its own: a click into a window of this
        /// kind holds up whoever writes into it until a key is pressed, and that must not be whoever answers UNS-XLS.
        /// </summary>
        private static void Say(string text)
        {
            lock (Screen)
            {
                if (Screen.Count >= MostWaiting) return;
                Screen.Add(text);
                Monitor.Pulse(Screen);
            }
        }

        private static bool Unwritten()
        {
            lock (Screen) return writing || Screen.Count > 0;
        }

        private static void WriteToWindow()
        {
            while (true)
            {
                string text;
                lock (Screen)
                {
                    writing = false;
                    while (Screen.Count == 0) Monitor.Wait(Screen);
                    text = Screen[0];
                    Screen.RemoveAt(0);
                    writing = true;
                }
                try
                {
                    Console.Out.WriteLine(text);
                    Console.Out.Flush();
                }
                catch (IOException)
                {
                    // Nobody reads it any more.
                }
            }
        }
    }
}
