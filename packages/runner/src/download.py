# Fetches one file into out/. Runs in the container, after the preparation in launch.py, with internet access.
# Prints one line of JSON: a problem, or the types of the files inside an archive for the runner to check.
import http.client, ipaddress, json, mimetypes, re, socket, ssl, tarfile, urllib.parse, zipfile

MAX_REDIRECTS = 5
MAX_INSIDE = 10_000
# How programs and scripts begin, whatever the file is called
PROGRAM_STARTS = (b"MZ", b"\x7fELF", b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe", b"L\0\0\0\x01\x14\x02\0", b"dex\n")
SCRIPT_STARTS = (b"#!", b"@echo", b"<?php", b"<job", b"<package>", b"<hta:", b"<script", b"[internetshortcut]",
                 b"windows registry editor", b"regedit4", b"[autorun]", b"[version]")
CLOSED_ARCHIVES = (b"7z\xbc\xaf\x27\x1c", b"Rar!", b"MSCF")


class Refused(Exception):
    pass


def is_public(address):
    ip = ipaddress.ip_address(address)
    if ip.version == 6:
        inner = ip.ipv4_mapped or ip.sixtofour or (ip.teredo and ip.teredo[1])
        if not inner and ip in ipaddress.ip_network("64:ff9b::/96"):
            inner = ipaddress.ip_address(int(ip) & 0xFFFFFFFF)
        if inner:
            return is_public(str(inner))
    return ip.is_global and not ip.is_multicast


def connect_public(address, timeout=30, source_address=None):
    """Looks the name up once and connects to that same address, so the answer cannot change after the check."""
    found = socket.getaddrinfo(*address, type=socket.SOCK_STREAM)
    if not found or not all(is_public(entry[4][0]) for entry in found):
        raise Refused("That address is on this laptop or a private network, so it was refused.")
    for number, entry in enumerate(found, 1):
        try:
            return socket.create_connection(entry[4][:2], timeout)
        except OSError:
            if number == len(found):
                raise


def request(url):
    """Follows redirects and checks every address on the way."""
    for _ in range(MAX_REDIRECTS + 1):
        parts = urllib.parse.urlsplit(url)
        if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password:
            raise Refused("Only plain http and https addresses can be downloaded.")
        if parts.scheme == "https":
            connection = http.client.HTTPSConnection(parts.hostname, parts.port, timeout=30, context=ssl.create_default_context())
        else:
            connection = http.client.HTTPConnection(parts.hostname, parts.port, timeout=30)
        connection._create_connection = connect_public
        target = urllib.parse.quote(parts.path or "/", safe="/%:@!$&'()*+,;=~-._") + ("?" + urllib.parse.quote(parts.query, safe="/%:@!$&'()*+,;=~-._?") if parts.query else "")
        connection.request("GET", target, headers={"User-Agent": "Mozilla/5.0", "Accept": "*/*", "Accept-Encoding": "identity"})
        response = connection.getresponse()
        if response.status in (301, 302, 303, 307, 308):
            url = urllib.parse.urljoin(url, response.headers.get("Location", ""))
            connection.close()
            continue
        if response.status != 200:
            raise Refused(f"The website answered with error {response.status}.")
        return url, response
    raise Refused("The address redirects too many times.")


def file_name(url, headers):
    given = headers.get_filename() or urllib.parse.unquote(urllib.parse.urlsplit(url).path)
    name = re.sub(r'[<>:"|?*\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069]', "_", re.split(r"[\\/]", given)[-1]).strip(" .")[-120:]
    if not name or re.fullmatch(r"(con|prn|aux|nul|com\d|lpt\d)(\..*)?", name, re.I):
        name = "download"
    if "." not in name:
        name += mimetypes.guess_extension(headers.get_content_type()) or ".bin"
    return name


def check_start(data):
    """Refuses anything that begins like a program or a script."""
    text = data.removeprefix(b"\xef\xbb\xbf")
    if text[:2] in (b"\xff\xfe", b"\xfe\xff"):
        text = text.decode("utf-16", "ignore").encode("utf-8", "ignore")
    text = re.sub(rb"^(\s|<\?xml[^>]*>|<!--.*?-->)+", b"", text, flags=re.S).lower()
    if data.startswith(PROGRAM_STARTS) or text.startswith(SCRIPT_STARTS):
        raise Refused("The file is a script or program, so it was refused.")


def check_content(path):
    """Checks a file and the files inside it. Returns the types found inside, for example ["x.pdf"]."""
    with open(path, "rb") as file:
        start = file.read(4096)
    check_start(start)
    if start.startswith(CLOSED_ARCHIVES):
        raise Refused("The file is an archive that cannot be checked, so it was refused.")
    if start.startswith(b"\xd0\xcf\x11\xe0") and not re.search(r"\.(doc|xls|ppt|msg|dot|xlt|pot|pps|vsd|pub|mpp)$", path, re.I):
        raise Refused("The file is an installer or is named wrongly, so it was refused.")  # .msi shares its format with old Office files
    names = []
    # shortcut: looks one archive deep; Windows Security looks deeper. Open inner archives too if harmful ones get through
    if zipfile.is_zipfile(path):
        with zipfile.ZipFile(path) as archive:
            for entry in archive.infolist()[:MAX_INSIDE + 1]:
                names.append(entry.filename)
                if entry.flag_bits & 1:
                    raise Refused("The file is a locked archive that cannot be checked, so it was refused.")
                if not entry.is_dir():
                    with archive.open(entry) as inner:
                        check_start(inner.read(4096))
    elif tarfile.is_tarfile(path):
        with tarfile.open(path) as archive:
            for entry in archive:
                names.append(entry.name)
                if len(names) > MAX_INSIDE:
                    break
                if entry.isfile():
                    check_start(archive.extractfile(entry).read(4096))
    if len(names) > MAX_INSIDE:
        raise Refused("The archive holds too many files to check, so it was refused.")
    if any(name.lower().endswith("vbaproject.bin") for name in names):
        raise Refused("The document contains macros, so it was refused.")
    return sorted({"x." + name.rstrip("/. ").rsplit(".", 1)[-1][-20:] for name in names if "." in name})


def main(url, limit_mb):
    url, response = request(url)
    path = os.path.join("out", file_name(url, response.headers))
    left = limit_mb * 1024 * 1024
    with open(path, "wb") as file:
        while data := response.read(65536):
            left -= len(data)
            if left < 0:
                raise Refused(f"The file is larger than {limit_mb} MB.")
            file.write(data)
    if response.length:
        raise Refused("The download stopped halfway.")
    return {"contains": check_content(path)}


if __name__ == "__main__":
    try:
        result = main(sys.argv[1], int(sys.argv[2]))
    except Refused as error:
        result = {"problem": str(error)}
    except (OSError, http.client.HTTPException, ValueError) as error:
        result = {"problem": f"The download failed: {error}"}
    except (zipfile.BadZipFile, tarfile.TarError, RuntimeError, NotImplementedError):
        result = {"problem": "The file is an archive that cannot be checked, so it was refused."}
    print(json.dumps(result))
