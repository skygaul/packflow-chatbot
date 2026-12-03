"""PackFlow 공개 문서 -> app/public/chunks.json

청크 본문은 원문 줄 범위를 그대로 복사한다(손으로 옮겨 적지 않는다).
실행: python -X utf8 corpus/build_chunks.py   (프로젝트 루트에서)

스펙 한 줄: (id, 파일, [줄범위...], section, 앵커)
 - 줄 번호는 1부터, 양 끝 포함. 범위를 여러 개 주면 이어 붙인다(사이는 빈 줄).
 - url = REPO_BLOB + 파일 + (앵커가 있으면 #앵커)
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "corpus" / "sources"
OUT = ROOT / "app" / "public" / "chunks.json"
REPO_BLOB = "https://github.com/eple-lab/pack-flow/blob/main/"
MIN_LEN = 120

SPECS = [
    # --- README: 소개, 배포, 기능, 적용 범위, 출처, 이용 범위
    ("PF-001", "README.md", [(3, 7)], "README › 소개", ""),
    ("PF-002", "README.md", [(9, 16)], "README › 배포 URL", "배포-url"),
    ("PF-003", "README.md", [(18, 27)], "README › 핵심 기능", "핵심-기능"),
    ("PF-004", "README.md", [(31, 34)], "README › 현업 적용", "현업-적용"),
    ("PF-005", "README.md", [(117, 121)], "README › 제출 정보 (외부 코드·데이터·모델 출처)", "제출-정보"),
    ("PF-006", "README.md", [(123, 130), (132, 136)], "README › 저작권과 이용 범위", "저작권과-이용-범위"),
    # --- 00 개요
    ("PF-007", "docs/00-overview.md", [(9, 18)], "개요 › 2. 사용자와 문제 (팀원 식별 열 제외)", "2-사용자와-문제"),
    ("PF-008", "docs/00-overview.md", [(20, 24)], "개요 › 3. 대표 시나리오", "3-대표-시나리오-입력--행동--결과"),
    ("PF-009", "docs/00-overview.md", [(26, 32)], "개요 › 4. 범위", "4-범위"),
    # --- PRD
    ("PF-010", "DevelopDoc/PRD.md", [(52, 58)], "PRD › 6. 하지 않을 기능", "6-하지-않을-기능-해커톤-기간"),
    ("PF-011", "DevelopDoc/PRD.md", [(60, 71)], "PRD › 7. 완료 판정 테스트", "7-완료-판정-테스트-조건--행동--기대-결과"),
    # --- 09 기능 목록
    ("PF-012", "docs/09-features.md", [(28, 35)], "기능 목록 › 구매·입고", "구매--입고-step-1--3"),
    ("PF-013", "docs/09-features.md", [(37, 44)], "기능 목록 › 판매·출고", "판매--출고-step-1--3"),
    ("PF-014", "docs/09-features.md", [(46, 52)], "기능 목록 › 재고 원장·대시보드", "재고-원장--대시보드-step-1--3--4"),
    ("PF-015", "docs/09-features.md", [(54, 60)], "기능 목록 › 일괄 등록", "일괄-등록-step-3--4"),
    ("PF-016", "docs/09-features.md", [(62, 70)], "기능 목록 › AI 에이전트", "ai-에이전트-step-5"),
    ("PF-017", "docs/09-features.md", [(88, 97)], "기능 목록 › 2. MVP에서 하지 않는 것", "2-mvp에서-하지-않는-것"),
    ("PF-018", "docs/09-features.md", [(103, 116)], "기능 목록 › 3. 용어·이름 규칙", "3-용어--이름-규칙"),
    # --- TECH_SPEC
    ("PF-019", "DevelopDoc/TECH_SPEC.md", [(9, 18)], "기술 명세 › 1. 기술 스택·환경", "1-기술-스택--환경"),
    ("PF-020", "DevelopDoc/TECH_SPEC.md", [(39, 48)], "기술 명세 › 설계 원칙 네 가지", "설계-원칙-네-가지와-강제-장치"),
    ("PF-021", "DevelopDoc/TECH_SPEC.md", [(52, 62)], "기술 명세 › 3. 데이터 구조", "3-데이터-구조"),
    ("PF-022", "DevelopDoc/TECH_SPEC.md", [(66, 77)], "기술 명세 › 4. 상태 전이 (구매)", "4-상태-전이"),
    ("PF-023", "DevelopDoc/TECH_SPEC.md", [(79, 86)], "기술 명세 › 4. 상태 전이 (판매)", "4-상태-전이"),
    ("PF-024", "DevelopDoc/TECH_SPEC.md", [(92, 110)], "기술 명세 › 5. 재고 함수(RPC)", "5-재고-함수-rpc"),
    ("PF-025", "DevelopDoc/TECH_SPEC.md", [(114, 130)], "기술 명세 › 6. API 계약 (공통·오류 코드)", "6-api-계약"),
    ("PF-026", "DevelopDoc/TECH_SPEC.md", [(145, 147)], "기술 명세 › AI 허용 액션 6개", "ai-허용-액션-6개뿐"),
    ("PF-027", "DevelopDoc/TECH_SPEC.md", [(155, 163)], "기술 명세 › 7. 보안 (다섯 겹)", "7-보안"),
    ("PF-028", "DevelopDoc/TECH_SPEC.md", [(165, 171)], "기술 명세 › 7. 보안 (키·권한 테스트·LLM 위험·남는 위험)", "7-보안"),
    ("PF-029", "DevelopDoc/TECH_SPEC.md", [(175, 180)], "기술 명세 › 8. 비용·사용량 상한·실패 시 대안", "8-비용--사용량-상한--실패-시-대안"),
    ("PF-030", "DevelopDoc/TECH_SPEC.md", [(184, 191)], "기술 명세 › 9. 성능 측정", "9-성능-측정-step-4"),
    # --- 04 API 계약
    ("PF-031", "docs/04-api-contract.md", [(116, 116), (135, 141)], "API 계약 › 3.6 일괄 등록", "36-일괄-등록"),
    ("PF-032", "docs/04-api-contract.md", [(153, 162)], "API 계약 › 3.8 AI 에이전트 (라우트·확인·일부 저장)", ""),
    ("PF-033", "docs/04-api-contract.md", [(187, 199)], "API 계약 › 3.8 AI 에이전트 (ChatReply·허용 액션 규칙)", ""),
    # --- 03 데이터 모델
    ("PF-034", "docs/03-data-model.md", [(163, 177)], "데이터 모델 › 함수 안 순서(출고 예)", "함수-안-순서-출고-예"),
    ("PF-035", "docs/03-data-model.md", [(185, 195)], "데이터 모델 › 5. 권한(RLS·테이블 권한)", "5-권한-rls--테이블-권한"),
    ("PF-036", "docs/03-data-model.md", [(199, 204)], "데이터 모델 › 6. 불변식과 검산", "6-불변식과-검산"),
    # --- 10 화면, 07/test-report, 13 fixes
    ("PF-037", "docs/10-screens.md", [(31, 39)], "화면 구성 › 꼭 지킬 것", "꼭-지킬-것-html의-요약"),
    ("PF-038", "docs/records/test-report.md", [(8, 10)], "테스트 결과서 › 합계", ""),
    ("PF-039", "docs/records/test-report.md", [(95, 107)], "테스트 결과서 › 비고와 확인 못 한 것", "비고"),
    ("PF-040", "docs/13-fixes.md", [(31, 31), (35, 36)], "고친 기록 › #83 AI 한도 초과 안내 시각", ""),
]


# 가공은 이 둘뿐이다. 나머지 청크는 원문 줄을 그대로 복사한다.
DROP_LAST_TABLE_COL = {"PF-007"}  # 표의 마지막 열(팀원 GitHub 아이디) 제거
REPLACE = {  # 팀원 아이디 제거(링크 글자·사람 이름만. 파일 경로는 그대로)
    "PF-038": [(" 리뷰 sorek-charlie)", " 리뷰)")],
    "PF-028": [("[eple-step2-evidence](", "[step2-evidence](")],
}

# 팀원 아이디 검사: 파일 경로(.md 링크)는 허용, 그 밖에 남으면 실패
HANDLE = re.compile(r"eple|skygaul|sorek-charlie|jkspawn", re.I)
PATHLIKE = re.compile(r"[\w./-]*(?:eple|skygaul|sorek-charlie|jkspawn)[\w./-]*\.md")


def drop_last_col(text):
    out = []
    for line in text.split("\n"):
        if line.startswith("|"):
            cells = line.rstrip().rstrip("|").split("|")
            line = "|".join(cells[:-1]) + "|"
        out.append(line)
    return "\n".join(out)


def grab(path, ranges):
    lines = (SRC / path).read_text(encoding="utf-8").splitlines()
    parts = []
    for a, b in ranges:
        parts.append("\n".join(lines[a - 1 : b]))
    return "\n\n".join(parts).strip()


def main():
    chunks, problems = [], []
    seen = set()
    for cid, path, ranges, section, anchor in SPECS:
        if cid in seen:
            problems.append(f"{cid}: 중복 ID")
        seen.add(cid)
        text = grab(path, ranges)
        if cid in DROP_LAST_TABLE_COL:
            text = drop_last_col(text)
        for old, new in REPLACE.get(cid, []):
            if old not in text:
                problems.append(f"{cid}: 치환 대상 없음 {old!r}")
            text = text.replace(old, new)
        if HANDLE.search(PATHLIKE.sub("", text)):
            problems.append(f"{cid}: 팀원 아이디가 본문에 남음")
        url = REPO_BLOB + path + (f"#{anchor}" if anchor else "")
        if len(text) < MIN_LEN:
            problems.append(f"{cid}: {len(text)}자 (<{MIN_LEN})")
        chunks.append({"id": cid, "text": text, "url": url, "section": section})
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(chunks, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    lens = [len(c["text"]) for c in chunks]
    print(f"청크 {len(chunks)}개 -> {OUT}")
    print(f"길이 최소 {min(lens)} / 중앙 {sorted(lens)[len(lens)//2]} / 최대 {max(lens)}자")
    for p in problems:
        print("문제:", p)
    sys.exit(1 if problems else 0)


if __name__ == "__main__":
    main()
