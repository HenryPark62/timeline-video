"""Build app/data/cities.json (offline reverse-geocoding table) from GeoNames dumps.

Only needed to refresh the data; the generated file ships with the app.
  https://download.geonames.org/export/dump/cities15000.zip
  https://download.geonames.org/export/dump/alternateNamesV2.zip
Usage: python build_cities.py cities15000.zip alternateNamesV2.zip ../app/data/cities.json
"""
import io
import json
import re
import sys
import zipfile

HANGUL = re.compile(r"^[가-힣][가-힣 ·\-]*$")
# Sections of a city, abandoned / historical / destroyed places.
SKIP_FEATURES = {"PPLX", "PPLH", "PPLQ", "PPLW", "PPLCH"}
# GeoNames has no Korean name (or only a colonial-era Japanese reading) for these.
# Checked against their coordinates. Keyed by (country, GeoNames name).
OVERRIDES = {
    ("KR", k): v for k, v in {
        "Gunpo": "군포", "Seogwipo": "서귀포", "Hwado": "화도", "Sangju": "상주", "Muan": "무안",
        "Kwangyang": "광양", "Hongseong": "홍성", "Ungsang": "웅상", "Sinhyeon": "거제",
        "Nangen": "남원", "Naesŏ": "내서", "Kyosai": "거제", "Tongyeong": "통영", "Hwawŏn": "화원",
        "Uiwang": "의왕", "Pubal": "부발", "Kosong": "고성", "Chinch'ŏn": "진천", "Buyeo": "부여",
        "Okcheon": "옥천", "Eisen": "영천", "Gapyeong": "가평", "Sinan": "신안", "Kimje": "김제",
        "Koesan": "괴산", "Yeongdong": "영동", "Munsan": "문산", "Santyoku": "삼척",
        "Jungpyong": "증평", "Waegwan": "왜관", "Seonghwan": "성환", "Hayang": "하양",
        "Goseong": "고성", "Changsu": "장수", "Kinzan": "금산", "Yŏnmu": "연무",
        "Gaigeturi": "애월", "Taesal-li": "대산", "Buan": "부안", "Jenzan": "선산",
    }.items()
} | {
    ("JP", "Saitama"): "사이타마", ("JP", "Sendai"): "센다이", ("JP", "Sagamihara"): "사가미하라",
}
# City sub-districts that GeoNames lists as separate towns.
SKIP_PLACES = {("KR", n) for n in ("Tallang-dong", "Ara-dong", "Ora-dong", "Namsa")}
ADMIN_SUFFIX = re.compile(r"(특별자치시|특별시|광역시)$")


def lines(zip_path, member):
    with zipfile.ZipFile(zip_path) as z, z.open(member) as f:
        for line in io.TextIOWrapper(f, encoding="utf-8"):
            yield line.rstrip("\n").split("\t")


def clean(name):
    name = ADMIN_SUFFIX.sub("", name.strip()).strip()
    if name.endswith(" 시"):
        name = name[:-2]
    elif name.endswith("시") and len(name) >= 3:
        name = name[:-1]
    return name


def main(cities_zip, alt_zip, out_path):
    cities = {r[0]: r for r in lines(cities_zip, "cities15000.txt") if r[7] not in SKIP_FEATURES}

    best = {}  # geonameid -> (rank, name)
    for r in lines(alt_zip, "alternateNamesV2.txt"):
        gid, lang, name = r[1], r[2], r[3]
        if lang != "ko" or gid not in cities or not HANGUL.match(name):
            continue
        preferred, short, colloquial, historic = (x == "1" for x in r[4:8])
        if colloquial or historic:
            continue
        cleaned = clean(name)
        rank = (not preferred, not short, len(cleaned))
        if gid not in best or rank < best[gid][0]:
            best[gid] = (rank, cleaned)

    out = []
    for gid, r in cities.items():
        key = (r[8], r[1])
        if key in SKIP_PLACES:
            continue
        name = OVERRIDES.get(key) or (best[gid][1] if gid in best else r[1])
        if name == "광주" and float(r[4]) > 37:
            name = "경기 광주"
        if name == "서동" and r[8] == "KR":  # a district of Jeju City
            continue
        out.append([name, round(float(r[4]), 4), round(float(r[5]), 4), r[8], int(r[14] or 0)])
    out.sort(key=lambda c: -c[4])
    with open(out_path, "w", encoding="utf-8", newline="\n") as f:
        json.dump(out, f, ensure_ascii=False, separators=(",", ":"))
    print(f"{len(out)} cities, {len(best)} with a Korean name")


if __name__ == "__main__":
    main(*sys.argv[1:4])
