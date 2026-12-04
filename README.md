# PackFlow 문서 안내 챗봇

[PackFlow](https://github.com/eple-lab/pack-flow)(소규모 판매자용 미니 ERP)의 공개 문서만 근거로 답하는 RAG 챗봇입니다.
답변 문장마다 근거 조각 ID(`[PF-003]`)를 붙이고, 자료에 없는 질문에는 "자료에서 찾지 못했습니다"라고 답한 뒤 답할 수 있는 주제를 안내합니다.

- **바로 쓰기:** https://skygaul.github.io/packflow-chatbot/
- **기획 문서:** [PRD.md](PRD.md)
- 모두의연구소 Main Quest 4 "내 도메인에서 더 잘 대답해주는 RAG 챗봇 만들기" 제출물입니다.

## 어떻게 동작하나요

![PackFlow 안내 챗봇 구조: 질문 → 임베딩 → 하이브리드 검색 → 재순위 → 근거 청크 → 프롬프트 조립 → LLM 스트리밍 → 출처 재시도 → 자동 판정](docs/architecture.svg)

| 단계 | 내용 |
|---|---|
| 자료 | PackFlow 저장소 문서 18개를 사실 단위로 나눈 **40조각** ([app/public/chunks.json](app/public/chunks.json)). 조각마다 `id`, `url`(원문 링크), `section`, `text` |
| 임베딩 | `onnx-community/embeddinggemma-300m-ONNX` (q8), 브라우저에서 실행. 조각 벡터는 미리 계산해 [vectors.onnx.json](app/public/vectors.onnx.json)에 저장 |
| 검색 | 벡터(코사인) 상위 5개 + BM25 상위 5개를 합침(평균 약 8개 후보) |
| 재순위 | `Horizon-Labs/multilingual-reranker-small` (q8), 브라우저에서 실행. 상위 6개를 근거로 사용. 한 섹션을 나눈 조각은 함께 넣음 |
| 약한 근거 | 가장 높은 재순위 점수가 0.1 미만이면 "이 질문에 딱 맞는 문서를 못 찾았어요. 그래서 이 답은 믿기 전에 확인해 보세요." 경고. 질문을 막지는 않고, 거절 여부는 모델이 판단 |
| 생성 | OpenAI 호환 API. 연결 창에서 **Colab 서버**(vLLM + `cyankiwi/Qwen3.5-4B-AWQ-4bit`) 또는 **Gemini API 키**(`gemini-3.5-flash-lite`)를 고름. 스트리밍, 중지 가능 |
| 출처 재시도 | 내용은 있는데 인용이 하나도 없으면 같은 근거로 한 번 더 생성 |
| 자동 판정 | 같은 모델이 JSON 스키마로 근거성·지어냄·거절·합격 기준을 판정하고 1~5점을 매김. 참고용 |
| 사람 평가 | 답변마다 도움이 됐어요/아니에요와 메모. 이 브라우저에만 저장되고 JSON으로 내보낼 수 있음 |

임베딩·재순위 모델(약 600MB)은 처음 한 번만 내려받고 브라우저 저장소(OPFS)에 보관합니다. 다음 방문부터는 바로 불러옵니다.

## 평가 결과

질문 45개(수용 기준 15 + 보정 30, 자료 안 21·경계 14·자료 밖 10)로 설정을 하나씩 바꿔 비교했습니다. "사람 판정"은 답을 하나씩 직접 읽고 합격 기준을 채웠는지 본 결과이고, 자동 판정(LLM-as-a-Judge)은 참고로 함께 적었습니다.
전체 표: [eval/results/settings-comparison.md](eval/results/settings-comparison.md)

| 비교 | 결과 | 자세히 |
|---|---|---|
| 검색 방식 | 하이브리드(벡터+BM25)+재순위가 판정 합격 33/45, 벡터만은 29/45. 기대 근거 1위 적중 24/33 대 20/33 | 표 1·4 |
| 근거 개수 | top 3은 기대 조각 커버율 0.63으로 떨어지고(합격 26/45), top 8은 커버율 0.91이지만 생성이 6.0초 → 8.8초로 느려짐. 기본값 top 6 | 표 1 |
| 프롬프트 | 규칙 없는 기본 프롬프트는 출처가 붙은 문장이 4%(규칙 프롬프트 79%). 유창함은 둘 다 100%라, 글이 자연스러운 것과 근거가 있는 것은 따로 봐야 함 | 표 1 |
| 개선 사이클 | 실패 12건을 단계별로 나눠 가장 큰 원인(경계 질문에서 자료 밖 단정)을 프롬프트로 고침. 사람 판정 33 → 30(부작용) → 33/45 | 표 2, [실패 분석](eval/results/review-2026-12-03T07-19-46-set-baseline.md) |
| 재순위 속도 | 후보를 각 10개 → 5개, 입력을 512 → 384토큰으로 줄여 2.7배 빨라짐(브라우저 24.5초 → 약 7초). 사람 판정 33 → 32/45로 품질 유지 | 표 5 |
| 엔진 | 같은 프롬프트에서 Gemini(`gemini-3.5-flash-lite`) 40/45, Qwen 4B 30/45. 판정 모델만 바꿔도 사람 판정과의 일치는 33 → 34/45로 비슷함 | 표 3, [Gemini 검수](eval/results/review-2026-12-03T08-27-56-eng-gemini.md) |
| 임베딩 엔진 | 앱 기본 설정에서 ONNX(브라우저) 커버율 0.89, Ollama 0.86으로 거의 같음. 같은 `embeddinggemma`여도 두 엔진의 벡터는 섞어 쓸 수 없음. 설치가 필요 없는 ONNX 유지 | [비교](eval/results/embed-engines.md) |
| 수용 기준 (배포 URL) | Qwen: 자료 안 6/6 출처 포함·내용 4/6(기준 4 이상), 자료 밖 2/2 거절, 경계 6/7 적절(기준 5 이상), 45문항 사람 판정 30 이상으로 PRD 기준 충족. Gemini: 출처 6/6·내용 5/6, 거절 2/2(주제 안내까지), 경계 7/7 | [Qwen](eval/results/acceptance-2026-12-03.md), [Gemini](eval/results/acceptance-2026-12-03-gemini.md) |

## 사용법 (링크만 받은 경우)

챗봇 화면은 GitHub Pages에 있고, 답변을 만드는 모델은 각자 연결합니다. 연결 창에서 두 방식 중 하나를 고르고, 언제든 바꿀 수 있습니다.

- **Colab 서버:** Colab에서 vLLM 서버(Qwen3.5-4B)를 돌리고 ngrok 주소로 연결합니다. 아래 1번을 따릅니다.
- **Gemini API 키:** [Google AI Studio](https://aistudio.google.com/apikey)에서 받은 키 하나만 넣습니다. 주소와 모델(`gemini-3.5-flash-lite`)은 앱이 채우므로 1번은 건너뜁니다.
  - 키는 구글 계정만 있으면 무료로 받을 수 있고 결제 정보가 필요 없습니다. 연결 창의 **AI Studio에서 무료 키 받기** 버튼으로도 열립니다.
  - 키는 각자 받아 주세요. 다른 사람의 키를 빌리면 그 사람의 무료 한도를 함께 쓰고, 키가 그대로 보입니다.
  - 무료 키로 보낸 질문은 Google이 서비스 개선에 쓸 수 있습니다. 개인정보는 넣지 마세요.

### 1. Colab에서 모델 서버 띄우기 (Colab 서버 방식일 때)

1. Colab 노트북에서 vLLM 서버를 실행합니다(모델: `cyankiwi/Qwen3.5-4B-AWQ-4bit`).
   사용한 노트북은 강의에서 제공받은 것이라 이 저장소에 공개하지 않습니다.
2. [ngrok](https://dashboard.ngrok.com/get-started/your-authtoken)에서 authtoken을 받아 노트북에 넣습니다.
3. 노트북이 출력하는 ngrok 주소(`https://xxxx.ngrok-free.app` 형태)를 복사합니다.

> - **CORS:** 브라우저(GitHub Pages)에서 서버로 직접 요청하므로, vLLM 서버가 다른 주소의 요청을 허용해야 합니다(`--allowed-origins`).
>   허용하지 않으면 챗봇 화면에 "서버에 연결하지 못했어요"가 뜹니다.
> - **주소 변경:** ngrok 주소는 Colab 세션마다 바뀌므로, 새로 띄울 때마다 챗봇에 다시 넣어야 합니다.
> - **다른 서버:** OpenAI 호환 `/chat/completions`를 제공하는 서버라면 Colab이 아니어도 연결할 수 있습니다. 주소에 경로가 없을 때만 `/v1`을 붙이므로, 경로가 있는 주소(예: Gemini의 `https://generativelanguage.googleapis.com/v1beta/openai`)는 그대로 씁니다. Gemini는 연결 창의 **Gemini API 키** 방식으로 고르는 편이 간단합니다.

### 2. 챗봇에 연결하기

1. https://skygaul.github.io/packflow-chatbot/ 을 엽니다.
2. 오른쪽 위 **서버 연결** 버튼을 누르면 연결 창이 열립니다(처음 방문하면 저절로 열림). 맨 위 **연결 방식**에서 하나를 고릅니다.
   - **Colab 서버:** ngrok 주소를 붙여넣고 **연결 확인**을 누릅니다. 끝의 `/v1`은 자동으로 붙습니다.
   - **Gemini API 키:** 키를 붙여넣고 **연결 확인**을 누릅니다.
3. "연결됨"과 "임베딩·재순위 모델 준비 완료"가 보이면 **챗봇으로 돌아가기**를 누르고 질문합니다. 처음에는 인사말 아래 예시 질문 버튼을 눌러도 되고, 그다음부터는 빈 입력창에서 `Tab`을 누르면 예시 질문이 채워집니다.

- 방식마다 입력한 값이 따로 남아서, 방식을 바꿨다가 돌아와도 다시 입력하지 않아도 됩니다. 답변과 자동 판정은 모두 고른 모델이 만듭니다.
- 서버 주소, 모델 이름, 고른 방식은 이 브라우저(localStorage)에만, API 키는 탭을 닫으면 지워지는 sessionStorage에만 저장됩니다. 코드나 저장소에는 들어가지 않습니다. Gemini 키는 Google 주소로만 보냅니다.
- Gemini 무료 키는 요청 횟수 제한이 있습니다. 질문 하나에 답변·판정(·출처 재시도)으로 2~3번 요청하므로, 빠르게 여러 번 물으면 "요청이 너무 많아요(429)"가 뜰 수 있습니다.
- ngrok 무료 주소의 경고 페이지는 앱이 `ngrok-skip-browser-warning` 헤더로 건너뜁니다.
- 다른 모델을 쓰려면 **모델 이름**을 서버의 모델 이름으로 바꿉니다. Qwen3 계열은 요청마다 생각 단계를 끕니다(`enable_thinking: false`).

### 서버 주소 다루기 (보안)

사용한 Colab 서버는 API 키 없이 모든 출처의 요청을 받도록 떠 있어서, **ngrok 주소를 아는 사람은 누구나 그 서버로 모델을 돌릴 수 있습니다.**
서버에는 모델만 있고 저장된 데이터는 없으므로 정보가 새지는 않지만, GPU 사용량이 소모되고 응답이 느려질 수 있습니다.

- ngrok 주소를 README, 저장소, 단체 채팅, 화면 캡처 등 공개된 곳에 올리지 않습니다. 이 저장소에는 예시 주소(`xxxx`)만 있습니다.
- 쓸 때만 서버를 켜고, 끝나면 Colab에서 **런타임 → 런타임 연결 해제 및 삭제**로 끕니다. ngrok 주소는 세션마다 바뀌므로 예전 주소는 다시 쓸 수 없습니다.
- 다른 사람에게 써 보게 할 때는 그 시간에만 서버를 켜고, 주소는 개인 메시지로 전달합니다.
- 서버를 직접 띄울 수 있다면 vLLM에 `--api-key`를 걸고 같은 값을 챗봇의 **API 키** 칸에 넣으세요. `--allowed-origins`는 배포 주소(`https://skygaul.github.io`)만 허용하는 것이 안전합니다.

챗봇 쪽에서는 서버 주소를 이 브라우저(localStorage)에만, API 키를 탭이 닫히면 지워지는 sessionStorage에만 저장하고, 배포된 페이지는 콘텐츠 보안 정책(CSP)으로 이 사이트 밖의 스크립트를 막습니다.

### 문제가 생기면

| 화면 메시지 | 확인할 것 |
|---|---|
| 서버에 연결하지 못했어요 (Colab) | Colab의 vLLM 서버와 ngrok이 실행 중인지, ngrok 주소가 최신인지, 서버가 CORS를 허용하는지 |
| Gemini에 연결하지 못했어요 | 인터넷 연결. 회사·학교 네트워크가 Google API를 막고 있지 않은지 |
| 404 / 모델 없음 | (Colab) 모델 이름이 서버의 `/v1/models` 결과와 같은지 |
| 401 / 403 | (Colab) 서버에 `--api-key`를 걸었다면 같은 키를 API 키 칸에 입력. (Gemini) AI Studio에서 받은 키를 빠짐없이 붙여넣었는지 |
| 429 요청이 너무 많아요 | (Gemini) 무료 키의 횟수 제한. 잠시 기다렸다가 다시 묻기 |
| 모델을 내려받는 중에서 멈춤 | 첫 방문은 약 600MB를 받습니다. 브라우저 저장 공간이 부족하지 않은지 |

## 직접 실행하기 (개발)

Node.js 20.19 이상이 필요합니다.

```bash
cd app
npm install
npm run dev        # http://localhost:5173
npm run build      # app/dist 에 정적 파일 생성
```

`main` 브랜치에 올리면 [GitHub Actions](.github/workflows/pages.yml)가 빌드해서 GitHub Pages에 배포합니다.
배포할 때만 `PF_BASE=/<저장소 이름>/`으로 빌드 경로를 바꿉니다.

### 평가 스크립트

모델 서버 주소와 키는 환경 변수로만 받습니다.

```bash
cd app
# 질문 몇 개를 검색 → 답변까지 돌려 보기
PF_LLM_URL=https://xxxx.ngrok-free.app node scripts/try-answer.mjs "입고를 취소하면 재고는 어떻게 돼?"

# 질문 세트 전체(45문항)를 검색 → 생성 → 자동 판정. 결과는 eval/results/ 에 저장
PF_LLM_URL=https://xxxx.ngrok-free.app PF_LABEL=baseline node scripts/eval-answers.mjs

# 답변 엔진·판정 엔진을 Gemini로 (키는 저장소 밖 파일에 PF_GEMINI_KEY=... 로 두고 Google 주소로만 보냄)
PF_LLM_URL=https://generativelanguage.googleapis.com/v1beta/openai PF_LLM_MODEL=gemini-3.5-flash-lite \
  PF_PACE_MS=4000 PF_LABEL=eng-gemini node --env-file=$HOME/.packflow/gemini.env scripts/eval-answers.mjs

# 이미 만든 답변을 다른 판정 모델로 다시 판정 (판정 모델끼리 비교)
PF_JUDGE_URL=... PF_JUDGE_MODEL=... PF_LABEL=rejudge node scripts/rejudge.mjs ../eval/results/answers-<시각>-<라벨>.json

# 검색 설정 4종(벡터 / 하이브리드 / 각각 + 재순위)의 근거 커버율 비교 (모델 서버 필요 없음)
node scripts/eval-pipeline.mjs ../eval/questions.json 6
node scripts/eval-retrieval-grid.mjs   # 45문항 × 검색 4종 × top 3/6/8 → retrieval-grid.json
node scripts/eval-rerank-speed.mjs     # 후보 수 × 입력 길이별 재순위 시간 → rerank-speed.json
node scripts/eval-embed-engines.mjs    # 임베딩 엔진 ONNX vs Ollama(로컬, ollama pull embeddinggemma 필요) → embed-engines.json

# 위 결과와 사람 판정(eval/results/human-verdicts.json)을 모아 비교표 만들기
node scripts/report-settings.mjs       # → eval/results/settings-comparison.md

# 조각을 고친 뒤 벡터 다시 계산
npm run embed
```

## 폴더 구성

```
PRD.md                  기획 문서 (문제, 사용자, 자료 계획, 수용 기준, 실험 계획)
corpus/
  sources/              PackFlow 저장소에서 가져온 원문 문서
  build_chunks.py       원문 → 40조각
app/
  public/               chunks.json, vectors.onnx.json (검색 자료)
  src/lib/              검색(bm25, pipeline, rerank, embed), 프롬프트, LLM 연결, 자동 판정, 사람 평가
  src/App.tsx           화면
  scripts/              평가·실험 스크립트
eval/
  questions.json        수용 기준 질문 15개 (기대 근거 조각, 합격 기준 포함)
  calibration.json      보정 질문 30개 (자료 안 15, 경계 7, 자료 밖 8)
  results/              평가 실행 결과와 검토 메모
design/mockups/         화면 시안
```

## 알려진 한계

- Colab 서버 방식의 4B 모델은 표의 +/− 기호나 "하지 않는 기능" 목록을 잘못 읽는 경우가 있습니다. 출처를 눌러 원문을 확인하세요. 같은 프롬프트에서 Gemini 방식은 45문항 중 40개, Qwen 4B는 30개가 사람 판정을 통과했습니다.
- 자동 판정은 답을 만든 모델이 직접 하므로 참고용입니다. 45문항 기준 사람 판정과의 일치는 Qwen 4B로 실행마다 31~34/45, Gemini로 판정했을 때 34/45입니다([비교표](eval/results/settings-comparison.md)). 판정 출력을 짧게 줄여 보니 0.7초 빨라졌지만 일치가 28/45로 떨어져 되돌렸습니다.
- 답을 만드는 단계는 temperature 0.2라 같은 질문도 실행마다 답과 판정 점수가 조금씩 다를 수 있습니다.
- 재순위 모델이 브라우저에서 돌아 검색·재순위에 시간이 걸립니다. 후보를 줄인 뒤 개발 PC 기준 약 7초(전에는 20초 이상)이고, 느린 기기에서는 더 걸릴 수 있습니다.
- 자료는 2026-11 해커톤 시점의 PackFlow 문서입니다(자료 확인일: 2026-12-03). 저장소 관리자가 월 1회 원문 변경을 확인하고, 바뀌었으면 조각과 벡터를 다시 만들어 검색 평가와 수용 기준을 다시 돌립니다([PRD 5절](PRD.md#5-근거-자료-계획)).
