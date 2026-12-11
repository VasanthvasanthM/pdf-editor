# Encrypted fixtures

Nine small PDFs, committed rather than generated, because the suite needs to
prove it can open files **this project did not write**.

Everything else in `scripts/check.js` builds its own fixtures with `pdf-lib`,
which is exactly the right approach — an unrelated library has to agree before
a check passes. That trick is unavailable for encryption: `pdf-lib` cannot
encrypt. Verifying our decryption against our own encryption would only show
that the two halves share a misunderstanding, and a key derivation that is
wrong in the same way on both sides passes every test while opening none of
the user's actual files.

So these were produced by [pypdf](https://pypi.org/project/pypdf/) 6.21.2 — a
separate implementation, in another language, by other people — and checked in.

| File | Revision | Cipher | User password | Owner password |
| --- | --- | --- | --- | --- |
| `plain.pdf` | — | none | — | — |
| `rc4-40-r2.pdf` | 2 | RC4, 40-bit | `up` | `op` |
| `rc4-128-r3.pdf` | 3 | RC4, 128-bit | `up` | `op` |
| `aes-128-r4.pdf` | 4 | AES-128 | `up` | `op` |
| `aes-256-r5.pdf` | 5 | AES-256 (withdrawn draft) | `up` | `op` |
| `aes-256-r6.pdf` | 6 | AES-256 | `up` | `op` |
| `owner-only-rc4-128.pdf` | 3 | RC4, 128-bit | *(empty)* | `op` |
| `owner-only-aes-256.pdf` | 6 | AES-256 | *(empty)* | `op` |
| `restricted-aes-256.pdf` | 6 | AES-256 | *(empty)* | `op` |

Every one of them contains the text `SecretMarkerText42` on each page and in
its `/Title`, which is what lets a check confirm that **both** a stream and a
string were decrypted. A handler that gets streams right and strings wrong is
a real and easy mistake, and testing only the page text would miss it.

`restricted-aes-256.pdf` grants only the accessibility-extraction permission,
so it is the fixture for reading permission bits back.

The two `owner-only` files have an empty user password, which is the common
shape of a "protected" PDF: it opens with no prompt in every reader, and the
owner password only marks which restrictions a reader is asked to honour.

To regenerate them, with `pypdf` and `cryptography` installed:

```python
from pypdf import PdfWriter
from pypdf.constants import UserAccessPermissions as P

w = PdfWriter(clone_from="plain.pdf")
w.encrypt(user_password="up", owner_password="op", algorithm="AES-256")
w.write("aes-256-r6.pdf")
```
