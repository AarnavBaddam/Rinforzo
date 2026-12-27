#!/bin/zsh
# Builds dist/Synolo.app and dist/Synolo-<version>.dmg. Needs Xcode's command line tools and Node, and downloads nothing.
set -euo pipefail
cd "${0:A:h}/.."
root=$PWD
fail() { print -u2 "build: $1"; exit 1; }

version=$(node -p 'require("./package.json").version')
grep -q "VERSION = '$version'" src/server.ts || fail "src/server.ts and package.json name different versions"
node=$(node -p 'process.execPath')
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)' || fail "Node 22.18 or later is needed"
# One from Homebrew is split over many libraries, and would not run on another Mac.
otool -L "$node" | tail -n +2 | grep -qvE '^\s+(/usr/lib|/System)/' && fail "this Node needs other files. Use the one from nodejs.org"
arch=$(lipo -archs "$node")
# One mistake in a page script stops the whole page, and the window would stay on "Connecting to Sýnolo…".
for f in web/*.js; do node --check "$f" || fail "$f has a mistake, so the window would not open"; done

# macOS ties what the user allowed to the signature. With a certificate, every build is the same app to it. This one of the
# user's own is not trusted, so it is missing from the list that -v gives, and works all the same. One made under the app's
# old name stays in use: with another, macOS would forget what the user allowed.
sign_as=${SIGN_AS:-$(security find-identity "$HOME/Library/Keychains/login.keychain-db" 2>/dev/null | awk '/"(Synolo|Secondo) Local Signing"/ { print $2; exit }')}
if [[ -z $sign_as ]]; then
  sign_as=-
  print -u2 "build: WARNING: there is no certificate to sign with. To macOS this build is another app than the last one, so the user has to allow Accessibility, Screen Recording and Full Disk Access all over again. To make a certificate, run: mac/certificate.sh"
fi

work=$(mktemp -d)
mounted=
cleanup() { [[ -n $mounted ]] && hdiutil detach -quiet "$mounted" || true; rm -rf "$work"; }
trap cleanup EXIT

print "Drawing the icon"
swift mac/art.swift "$work"
iconutil -c icns "$work/icon.iconset" -o "$work/Synolo.icns"

print "Compiling"
app=$work/stage/Synolo.app/Contents
mkdir -p "$app"/{MacOS,Helpers,Resources/synolo}
slices=()
for a in ${=arch}; do swiftc -O -target "$a-apple-macos14.0" mac/{Server,Opening,Window,Voice,Shortcut,main}.swift -o "$work/Synolo-$a"; slices+=("$work/Synolo-$a"); done
lipo -create $slices -output "$app/MacOS/Synolo"
slices=()
for a in ${=arch}; do swiftc -O -target "$a-apple-macos14.0" mac/screen.swift -o "$work/screen-$a"; slices+=("$work/screen-$a"); done
lipo -create $slices -output "$app/Helpers/synolo-screen"

cp "$node" "$app/Helpers/node"
cp "$work/Synolo.icns" "$app/Resources/"
cp -R src web bin package.json README.md "$app/Resources/synolo/"
# Only the script the server runs: anything else in there is somebody's scratch work.
mkdir "$app/Resources/synolo/scripts"
cp scripts/local-savings.py "$app/Resources/synolo/scripts/"
license=${node:h:h}/LICENSE
[[ -f $license ]] && cp "$license" "$app/Resources/Node-LICENSE.txt"
cat > "$app/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Synolo</string>
  <key>CFBundleDisplayName</key><string>Synolo</string>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>LSHasLocalizedDisplayName</key><true/>
  <key>CFBundleIdentifier</key><string>dev.synolo.app</string>
  <key>CFBundleExecutable</key><string>Synolo</string>
  <key>CFBundleIconFile</key><string>Synolo</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
  <key>NSAppleEventsUsageDescription</key><string>Agents you gave full access want to work this app.</string>
  <key>NSDesktopFolderUsageDescription</key><string>Agents work in the folders you give them access to.</string>
  <key>NSDocumentsFolderUsageDescription</key><string>Agents work in the folders you give them access to.</string>
  <key>NSDownloadsFolderUsageDescription</key><string>Agents work in the folders you give them access to.</string>
  <key>NSMicrophoneUsageDescription</key><string>Sýnolo uses the microphone when you press the microphone button to dictate a task.</string>
  <key>NSSpeechRecognitionUsageDescription</key><string>Sýnolo turns your speech into text on this Mac when you press the microphone button.</string>
  <key>NSRemovableVolumesUsageDescription</key><string>Agents work in the folders you give them access to.</string>
</dict></plist>
PLIST
# The file is called Synolo.app, which is easy to type. This is the name that macOS shows for it.
mkdir "$app/Resources/en.lproj"
print -r -- '"CFBundleName" = "Sýnolo";
"CFBundleDisplayName" = "Sýnolo";' > "$app/Resources/en.lproj/InfoPlist.strings"
# Node keeps the signature it came with.
codesign --force --sign "$sign_as" --identifier dev.synolo.app.screen "$app/Helpers/synolo-screen"
codesign --force --sign "$sign_as" "$work/stage/Synolo.app"
codesign --verify --strict "$work/stage/Synolo.app"
"$app/Helpers/node" -e 0 || fail "node does not run inside the app"

print "Making the disk image"
[[ -e /Volumes/Synolo ]] && fail "a disk called Synolo is already open. Eject it first"
ln -s /Applications "$work/stage/Applications"
mkdir "$work/stage/.background"
tiffutil -cathidpicheck "$work/back@1x.png" "$work/back@2x.png" -out "$work/stage/.background/back.tiff" 2>/dev/null
hdiutil create -quiet -volname Synolo -srcfolder "$work/stage" -fs HFS+ -format UDRW "$work/open.dmg"
hdiutil attach -quiet -nobrowse -noautoopen "$work/open.dmg"
mounted=/Volumes/Synolo
swift mac/layout.swift $mounted $mounted/.background/back.tiff
sync
hdiutil detach -quiet $mounted || { sleep 2; hdiutil detach -quiet -force $mounted; }
mounted=
mkdir -p dist
dmg=$root/dist/Synolo-$version.dmg
rm -rf dist/Synolo.app "$dmg"
hdiutil convert -quiet "$work/open.dmg" -format ULMO -o "$dmg"
hdiutil verify -quiet "$dmg"
mv "$work/stage/Synolo.app" dist/
print "Signed: $(codesign -d -r- dist/Synolo.app 2>/dev/null | sed 's/.*designated => //')"
print "Done: $dmg ($(du -h "$dmg" | cut -f1 | tr -d ' '), for ${arch/ / and } Macs)"
