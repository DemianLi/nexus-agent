# 核對安裝內容

這一頁給主機管理者。用來確認下載的檔沒有損壞，以及裝好的套件跟清單一致。

- 全程不連網，主機上只要有 Node。
- 只適用從 Release 下載的 `tar.gz`。從原始碼跑的沒有套件清單，不能這樣核對。
- 每個檔是什麼，見[發版檔案查閱表](../reference/release-files.md)。

下面的 `<版本>` 都換成你下載的版號，例如 `0.8.0`。

## 核對

1. 在放下載檔的目錄核對雜湊。兩行都要印 `OK`。

   ```bash
   sha256sum -c nexus-agent-<版本>-linux-x64.tar.gz.sha256 nexus-agent-<版本>-linux-x64.cdx.json.sha256
   ```

2. 還沒解開的先解開。這只多一個資料夾，不會換掉正在用的版本。

   ```bash
   sudo mkdir -p /opt/nexus-agent
   sudo tar --no-same-owner -xzf nexus-agent-<版本>-linux-x64.tar.gz -C /opt/nexus-agent
   ```

   在放下載檔的目錄，確認裡面的套件清單就是 Release 附的那一份。沒有輸出就是相同。

   ```bash
   cmp /opt/nexus-agent/nexus-agent-<版本>-linux-x64/sbom.cdx.json nexus-agent-<版本>-linux-x64.cdx.json
   ```

   用 Docker 部署的在主機上另外解開一份來核對，路徑換成你解開的位置。

3. 列出每一顆套件的名字、版本和授權，拿去對機關的弱點資料庫。

   ```bash
   cd /opt/nexus-agent/nexus-agent-<版本>-linux-x64
   node -e 'const b=require("./sbom.cdx.json");for(const c of [b.metadata.component,...b.components])console.log(`${c.group?c.group+"/":""}${c.name}@${c.version}\t${c.licenses.map(l=>l.expression??l.license.id??l.license.name).join(" ")}`)'
   ```

4. 在同一個目錄，把實際裝著的套件跟清單逐顆比對。

   ```bash
   node -e '
   const fs=require("fs"),path=require("path");
   const id=(dir)=>{const m=JSON.parse(fs.readFileSync(path.join(dir,"package.json"),"utf8"));return m.name+"@"+m.version};
   const installed=new Set([id(".")]);
   const store="node_modules/.pnpm";
   for(const entry of fs.readdirSync(store,{withFileTypes:true})){
     if(!entry.isDirectory()||entry.name==="node_modules")continue;
     const modules=path.join(store,entry.name,"node_modules");
     for(const first of fs.readdirSync(modules)){
       if(first.startsWith("."))continue;
       const names=first.startsWith("@")?fs.readdirSync(path.join(modules,first)).map((second)=>first+"/"+second):[first];
       for(const name of names){const dir=path.join(modules,name);if(!fs.lstatSync(dir).isSymbolicLink())installed.add(id(dir))}
     }
   }
   const lic="licenses/sandbox-spawner";
   const clibs=["musl","llvm-libunwind"];
   if(fs.existsSync(lic))for(const d of fs.readdirSync(lic))if(d!=="rust-std"){const m=/^(.+)-(\d+\.\d+\.\d+\S*)$/.exec(d);installed.add((m&&clibs.includes(m[1])?"":"cargo:")+(m?m[1]+"@"+m[2]:d))}
   if(fs.existsSync(lic+"/rust-std/COPYRIGHT-library.html"))installed.add("rust-std");
   for(const b of ["nexus-sandbox-spawner","nexus-supervisor","nexus-host","nexus-composition"])if(fs.existsSync("native/"+b))installed.add(b);
   const bom=JSON.parse(fs.readFileSync("sbom.cdx.json","utf8"));
   const key=(c)=>{const p=c.purl||"";return p.startsWith("pkg:generic/")&&!clibs.includes(c.name)?c.name:(p.startsWith("pkg:cargo/")?"cargo:":"")+(c.group?c.group+"/":"")+c.name+"@"+c.version};
   const listed=new Set([bom.metadata.component,...bom.components].map(key));
   const missing=[...installed].filter((x)=>!listed.has(x)),extra=[...listed].filter((x)=>!installed.has(x));
   if(missing.length+extra.length===0){console.log("一致："+installed.size+" 顆")}else{console.log("SBOM 漏了："+missing.join("、")+"\nSBOM 多了："+extra.join("、"));process.exitCode=1}'
   ```

   印 `一致：N 顆`、結束碼 0，就是沒問題。印 `SBOM 漏了` 或 `SBOM 多了`、結束碼 1，代表裝好的套件被加過或換過。重新解開一份再核對一次。

裝好之後想確認沒有人動過套件，隨時可以重做第 4 步。它比的是名字和版本，不比檔案內容。

## 核對原生執行檔

第 4 步只看執行檔在不在。要核對內容：

1. 在安裝目錄算出四支執行檔的雜湊。

   ```bash
   sha256sum native/*
   ```

2. 列出清單上記的雜湊，兩邊要一樣。

   ```bash
   node -e 'for(const c of require("./sbom.cdx.json").components)if(c.type==="application")console.log(c.hashes[0].content+"  native/"+c.name)'
   ```

## 這樣核對擋不住什麼

擋得住下載或搬運途中的損壞，擋不住惡意替換。雜湊檔和 `tar.gz` 放在同一個 Release 頁面，能換掉其中一個的人也換得掉另一個。安裝檔目前沒有數位簽章。
