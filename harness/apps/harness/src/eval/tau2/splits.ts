/**
 * 各領域寫死的題號。airline 是 τ² v2.0.0 自帶的 `train`／`test` 切分。banking_knowledge 沒有現成的切分：
 * 扣掉要模型當評審的 `task_102`，把 `nexus-banking-v1:task_<題號>` 取 SHA-256 排序，前 64 題是調整集。
 */
const ids = (text: string): readonly string[] => text.split(' ');

export const TUNE_TASKS = ids(
  '0 1 3 4 5 7 9 10 11 12 14 15 17 20 21 23 27 28 33 34 36 38 39 40 41 42 43 46 47 49',
);

export const HOLDOUT_TASKS = ids('2 6 8 13 16 18 19 22 24 25 26 29 30 31 32 35 37 44 45 48');

const bankingIds = (text: string): readonly string[] => ids(text).map((id) => `task_${id}`);

export const BANKING_TUNE_TASKS = bankingIds(
  '001 007 008 012 014 015 018 021 022 023 024 025 028 029 033 035 036 037 039 043 044 045 046 048 050 051 053 055 056 057 059 060 062 064 065 066 068 069 070 071 072 073 074 075 076 077 078 081 082 084 085 087 088 091 092 093 094 095 096 097 098 099 100 101',
);

export const BANKING_HOLDOUT_TASKS = bankingIds(
  '002 003 004 005 006 010 016 017 019 020 026 027 031 032 034 038 040 041 047 049 052 054 058 061 063 067 079 080 083 086 089 090',
);

/** τ² 有、但兩組都不收的題。 */
export const BANKING_EXCLUDED_TASKS = bankingIds('102');
