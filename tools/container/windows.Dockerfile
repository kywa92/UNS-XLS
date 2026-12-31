FROM node:24-bookworm-slim
# A stand-in Windows for testing the FSUIPC bridge: Wine, a C compiler for Windows programs, a C# compiler, and .NET for Wine.
RUN apt-get update \
 && apt-get install -y --no-install-recommends wine wine64 mono-mcs gcc-mingw-w64-x86-64-posix xvfb xauth ca-certificates curl binutils \
 && rm -rf /var/lib/apt/lists/*
# The file is held against the checksum that Wine itself carries for it.
RUN curl -fsSLo /opt/wine-mono.msi https://dl.winehq.org/wine/wine-mono/7.4.0/wine-mono-7.4.0-x86.msi \
 && sum=$(sha256sum /opt/wine-mono.msi | cut -d' ' -f1) && echo "wine-mono: $sum" \
 && f=$(find / -name 'appwiz.cpl' -path '*x86_64-windows*' 2>/dev/null | head -1) && echo "checked against $f" \
 && ( strings -a "$f"; strings -a -el "$f" ) | grep -qi "^$sum$" && echo "the checksum is the one in Wine"
ENV WINEPREFIX=/opt/prefix WINEARCH=win64 WINEDEBUG=-all
RUN xvfb-run -a sh -c "wineboot --init && wine msiexec /i /opt/wine-mono.msi /qn; wineserver -w" ; ls /opt/prefix/drive_c/windows/mono 2>/dev/null; rm -f /opt/wine-mono.msi; wine --version
