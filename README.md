# 3D Video Studio Khmer — v2 (រូបភាព AI + ចលនាកាមេរ៉ា)

## អ្វីដែលថ្មី
- **រូបភាពបែប Pixar ពី AI** សម្រាប់ឈុតនីមួយៗ ហើយមានចលនាកាមេរ៉ា (ពង្រីក/រំកិល) ធូលីអណ្ដែត និង vignette។
- **បន្ថែមរូបភាពរបស់អ្នកផ្ទាល់** (ប៊ូតុង «បន្ថែមរូបភាពរបស់អ្នក»): ១ រូប = ១ ឈុត មានចលនាដូចគ្នា។
- ផ្ទាំង «រូបភាព» ក្នុងម៉ឺនុយស្ដាំ: កែការពិពណ៌នា បង្កើតរូបភាពឡើងវិញ ប្ដូរចលនា។
- **Backend មិនត្រូវការ `npm install` ទៀតទេ** — ត្រូវការតែ Node.js 20+។

## ដំណើរការ (ងាយស្រួល)
1. ចម្លង `.env.example` ទៅជា `.env` ហើយដាក់ API key **ថ្មី** របស់អ្នក៖
   ```
   OPENAI_API_KEY=...key ថ្មី...
   ```
2. បើក Terminal / Command Prompt ក្នុងថត​នេះ ហើយវាយ៖
   ```
   node server.js
   ```
3. បើក Chrome ឬ Edge ទៅ http://localhost:3000
4. សរសេររឿង → ចុច «បង្កើតផែនការឈុតឆាក» → រង់ចាំរូបភាព (មួយរូបប្រហែល ១៥–៦០ វិនាទី) → ចុច «ចាក់» → «នាំចេញវីដេអូ»។

## ជម្រើស key
- **OpenAI**: `OPENAI_API_KEY` (រឿង + រូបភាព)។ បើ model រូបភាពប្ដូរឈ្មោះ សូមកែ `OPENAI_IMAGE_MODEL` ក្នុង `.env`។
- **Gemini** (ជម្រើស): `GEMINI_API_KEY` ហើយដាក់ `IMAGE_PROVIDER=gemini`។ ការបង្កើតរូបភាពដោយ Gemini ជាទូទៅត្រូវការគណនីបង់ប្រាក់។
- បើគ្មាន key រូបភាព សូមយក «បន្ថែមរូបភាពរបស់អ្នក» (រូបភាពពី Gemini/Meta AI/ផ្សេងៗ) — ដំណើរការដោយមិនចាំបាច់ប្រើ API។

## សុវត្ថិភាព
- **កុំចែករំលែក `.env`** ឬ key ក្នុងរូបថត/ឯកសារ zip។ ឯកសារ zip ចាស់មាន key ពិតក្នុង `.env.example` — សូមលុប (revoke) key នោះនៅ platform.openai.com ហើយបង្កើតថ្មី។
- Key នៅលើ Server ប៉ុណ្ណោះ មិនដែលនៅក្នុង HTML ទេ។

## កំណត់ចំណាំ
- ចលនាគឺចលនាកាមេរ៉ាលើរូបភាព (Ken Burns) មិនមែនតួអង្គដើរពិតប្រាកដទេ។ ចលនាតួអង្គពិតត្រូវការម៉ូដែលវីដេអូ (ថ្លៃជាង)។
- រូបភាពនីមួយៗបង្កើតដោយឡែក ដូច្នេះមុខតួអង្គអាចខុសគ្នាបន្តិច។ ការពិពណ៌នាតួអង្គត្រូវបានដាក់ក្នុងគ្រប់ឈុតដើម្បីជួយ។
- សំឡេងអាន: ប្រើសំឡេងពី MP3/WAV (ឧ. ពីកម្មវិធី Khmer dubber) ក្នុងផ្ទាំង «អក្សរ»។

## API
- `GET /api/health`
- `POST /api/video/plan` → `{ characters, scenes:[{..., imagePrompt, motion}] }`
- `POST /api/video/image` `{ prompt, style, aspect }` → `{ image: "data:image/png;base64,..." }`

## Deploy លើ Render (GitHub)
1. ឯកសារទាំងនេះត្រូវនៅ **ឫស (root) របស់ repo** (មិនមែនក្នុងថតរងទេ): `server.js`, `package.json`, `public/index.html`, `.gitignore`។
2. Render > Web Service: **Build Command** = `npm install` (ឬទុកទទេ) · **Start Command** = `node server.js`
3. Render > **Environment** > Add: `OPENAI_API_KEY` = key ថ្មី (និង `OPENAI_IMAGE_MODEL` បើចាំបាច់)។ ឯកសារ `.env` មិនឡើង GitHub ទេ ដូច្នេះត្រូវដាក់នៅទីនេះ។
4. Manual Deploy > Deploy latest commit។ បើក `https://ឈ្មោះរបស់អ្នក.onrender.com/api/health` ត្រូវឃើញ `"ok":true`។
5. Free plan: Server ដេកលក់ពេលមិនប្រើ — សំណើដំបូងអាចយឺត ~50 វិនាទី។
