#!/bin/zsh
# Makes "Synolo Local Signing", a code signing identity of your own in your login keychain. mac/build.sh signs with it, so
# that macOS knows every build as the same app and keeps its permissions. Does nothing if there is one that works.
# It is not trusted for anything, and need not be: codesign uses it all the same, and only codesign may use its key.
set -euo pipefail
umask 077
name='Synolo Local Signing'
keychain=$HOME/Library/Keychains/login.keychain-db
fail() { print -u2 "certificate: $1"; exit 1; }
# Apple's own. A newer openssl writes a format that the keychain refuses.
openssl=/usr/bin/openssl

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Without -v: macOS lists only trusted ones there.
identity() { security find-identity "$keychain" | awk '/"(Synolo|Secondo) Local Signing"/ { print $2; exit }'; }
works() {
  cp /usr/bin/true "$work/try"
  codesign --force --sign "$1" --identifier dev.synolo.try "$work/try" 2>/dev/null && codesign -d -r- "$work/try" 2>/dev/null | grep -q 'certificate leaf'
}

found=$(identity)
if [[ -n $found ]]; then
  works "$found" || fail "a certificate for signing is in your login keychain, but codesign cannot use it. Look at it in Keychain Access"
  print "The certificate is there and works."
  exit 0
fi

# A certificate of exactly this name without its key is left from an attempt that failed, and is of no use.
security find-certificate -a -c "$name" -Z "$keychain" 2>/dev/null | awk -v name="\"labl\"<blob>=\"$name\"" '/^SHA-1 hash:/ { hash = $3 } index($0, name) { print hash }' | while read -r hash; do
  security delete-certificate -Z "$hash" "$keychain" >/dev/null
  print "Removed a certificate without a key: $hash"
done

cat > "$work/request" <<END
[req]
distinguished_name = who
x509_extensions = use
prompt = no
[who]
CN = $name
[use]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
END
# The keychain takes the key only inside a file with a passphrase. It is made up here, shown nowhere, and gone with the file.
export SYNOLO_PASS=$($openssl rand -hex 24)
$openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 7300 -config "$work/request" -keyout "$work/key" -out "$work/certificate" 2>/dev/null || fail "openssl could not make a certificate"
$openssl pkcs12 -export -inkey "$work/key" -in "$work/certificate" -name "$name" -out "$work/both" -passout env:SYNOLO_PASS || fail "openssl could not pack the certificate"
# As a line of input, because other programs can see the arguments of a command.
print -r -- "import \"$work/both\" -k \"$keychain\" -f pkcs12 -x -P $SYNOLO_PASS -T /usr/bin/codesign" | security -i >/dev/null
unset SYNOLO_PASS

found=$(identity)
[[ -n $found ]] || fail "the keychain did not take the certificate"
works "$found" || fail "codesign cannot use the new certificate"
print "Made \"$name\" ($found) in your login keychain."
