The UNS-XLS bridge to FSUIPC
============================

FSUIPC talks only to programs on the simulator's own computer. This bridge runs
there and passes on what UNS-XLS asks of it. It works with FSUIPC 5 and 6
(Prepar3D v4 and v5) and with FSUIPC 7 (MSFS 2020 and 2024). FSUIPC does not
have to be registered.

UNS-XLS on the simulator PC itself
    There is nothing to start here. On the simulator connection page of
    UNS-XLS, choose "Find a simulator", or "Prepar3D or MSFS, through FSUIPC"
    with the address left empty. UNS-XLS starts and ends the bridge by itself.

UNS-XLS on another computer of the same network
    1. Copy this folder to the simulator PC.
    2. Double-click fsuipc-bridge.cmd. A window opens and shows an address,
       such as 192.168.1.40.
    3. If Windows asks whether Windows PowerShell may be reached from the
       network, allow it for private networks.
    4. In UNS-XLS, open the simulator connection page, choose "Prepar3D or
       MSFS, through FSUIPC", type the address, and use that connection.
    5. Leave the window open while you fly. Close it to end the bridge.

As administrator, or not
    Windows keeps programs apart when only one of them was started as
    administrator. So start the simulator and whoever asks it in the same way,
    both as administrator or neither of them. Whoever asks it is UNS-XLS if it
    runs on the simulator PC, and otherwise this bridge.

UNS-XLS says that the bridge is not answering
    - Is the window of the bridge still open, and is the address in UNS-XLS
      the one that it shows?
    - Is the network a private one? Windows 11 takes every new network for a
      public one, and then a permission for private networks does nothing. On
      the simulator PC, open Settings, "Network & internet", then "Wi-Fi" or
      "Ethernet", then the network you use, and choose "Private network".
    - Did you answer the question in step 3 with "Cancel", or without the
      rights of an administrator? Windows then keeps PowerShell away from the
      network and does not ask again. Open "Windows Defender Firewall with
      Advanced Security" (type "firewall" into the Start menu), choose
      "Inbound Rules", delete the rules named "Windows PowerShell", and start
      the bridge again. Now Windows asks again.

The permission in step 3 is for everything that Windows PowerShell runs, and it
stays. To take it back, delete the same rules.

Prepar3D stops when you click on UNS-XLS
    Prepar3D has an option "Pause on task switch". Turn it off in its options
    if UNS-XLS runs on the same PC.

What the bridge can do to the simulator
    It turns the heading bug of the autopilot, when UNS-XLS steers, and it can
    do nothing else. It answers only computers of your own network.

What is in here
    fsuipc-bridge.cs     the bridge. Windows itself has what compiles and runs
                         it: PowerShell and the .NET Framework. Nothing is
                         installed. The compiler puts its files into the
                         temporary folder for a moment.
    fsuipc-bridge.cmd    starts it for UNS-XLS on another computer.
