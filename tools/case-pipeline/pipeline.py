"""起诉状 -> 脱敏载荷 -> 本地渲染 sfqd / 案管导入 Excel 的最小原型。

安全边界：只有 masked_payload 会被交给模型；原文敏感字段只存在于本地
LocalVault 中，最终文书与 Excel 由本地代码还原后写出。
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import zipfile
from xml.sax.saxutils import escape as xml_escape

from tencent_docx import Document

WS = r"F:\Code_Project\Tool_Files\LingyuStudio"
DATA = r"D:\社交\Tencent Data\WeiXin\Documents\xwechat_files\wxid_5qelbe57atwi22_380a\msg\file\2026-12"
OUT = os.path.join(WS, "output", "case-pipeline")

COMPLAINT = os.path.join(DATA, "借贷起诉（要素式）(1)(1).docx")
XLSX_TEMPLATE = os.path.join(DATA, "调解组织案管批量导入-模板-更新(2).xlsx2026.7.17.xlsx")
SAMPLE = os.path.join(DATA, "sfqd示例(1).docx")

ORG = "临安市广上区泛泛民商事调解中心"
COURT = "临安市东林区人民法院"
CASE_NO = "(2026)调18782044号"
MEDIATOR = "张楚岚"
RECORDER = "李逍遥"
AGREEMENT_DATE = "2026年12月12日"
PERFORM_DATE = "2027年1月11日"  # 生效之日起 30 日


class LocalVault:
    """与 mask-core Vault 同构的本地映射库：token 不可逆，映射只留本地。"""

    def __init__(self) -> None:
        self.salt = secrets.token_hex(8)
        self.tokens: dict[str, str] = {}

    def token(self, kind: str, value: str) -> str:
        value = str(value or "").strip()
        if not value:
            return ""
        digest = hashlib.sha256((self.salt + "\x00" + kind + "\x00" + value).encode()).hexdigest()[:8]
        token = f"〔{kind}·{digest}〕"
        self.tokens[token] = value
        return token

    def restore(self, text: str) -> str:
        for token, value in self.tokens.items():
            text = text.replace(token, value)
        return text


def grab(text: str, pattern: str, default: str = "") -> str:
    m = re.search(pattern, text or "", re.S)
    return m.group(1).strip() if m else default


def extract_complaint() -> dict:
    doc = Document(COMPLAINT)
    def row_text(row) -> str:
        parts: list[str] = []
        for cell in row.cells:
            text = cell.text.replace("\r", "").strip()
            if text and (not parts or text != parts[-1]):
                parts.append(text)
        return "\n".join(parts)

    rows = [row_text(r) for r in doc.tables[0].rows]
    cause = ""
    for p in doc.paragraphs:
        m = re.match(r"^\s*（(.+?)纠纷）", p.text)
        if m:
            cause = m.group(1) + "纠纷"
            break

    def party(idx: int) -> dict:
        t = rows[idx]
        return {
            "name": grab(t, r"姓名：\s*([\u4e00-\u9fa5·]{2,8})"),
            "sex": grab(t, r"性别：\s*(男|女)"),
            "birth": grab(t, r"出生日期：\s*(\d{4}年\d{1,2}月\d{1,2}日)"),
            "nation": grab(t, r"民族：\s*([\u4e00-\u9fa5]{1,6})"),
            "phone": grab(t, r"联系电话：\s*(\d{11})"),
            "address": grab(t, r"住所地：\s*([^\n]+)"),
            "id": grab(t, r"证件号码：\s*([0-9Xx]{18})"),
        }

    return {
        "cause": cause or "民间借贷纠纷",
        "plaintiff": party(2),
        "defendants": [party(6)],
        "agent": {
            "name": grab(rows[3], r"姓名：\s*([\u4e00-\u9fa5·]{2,8})"),
            "org": grab(rows[3], r"单位：\s*([^\s]+)"),
            "phone": grab(rows[3], r"联系电话：\s*(\d{11})"),
        },
        "claims": {
            "principal": int(grab(rows[8], r"尚欠本金\s*(\d+)元", "0")),
            "interest": int(grab(rows[9], r"欠利息\s*(\d+)元", "0")),
            "total": int(grab(rows[14], r"(\d+)\s*元", "0")),
            "lawyer_fee": 0,
            "loan_date": grab(rows[20], r"(\d{4}年\d{1,2}月\d{1,2}日)"),
            "due_date": grab(rows[23], r"约定期限：\s*(\d{4}年\d{1,2}月\d{1,2}日)"),
            "rate_table": grab(rows[24], r"利率☑\s*([^（\n]+)"),
            "rate_text": grab(rows[15], r"约定(月利率[^\n；]+)"),
            "evidence": grab(rows[36], r"(证据清单[^\n]*)"),
        },
    }


def build_masked_payload(case: dict, vault: LocalVault) -> tuple[dict, list[str]]:
    secrets: list[str] = []

    def tok(kind: str, value: str) -> str:
        if value:
            secrets.append(value)
        return vault.token(kind, value)

    def party_dict(p: dict) -> dict:
        return {
            "name": tok("姓名", p["name"]),
            "sex": p["sex"],
            "birth": p["birth"],
            "nation": p["nation"],
            "phone": tok("手机号", p["phone"]),
            "address": tok("住址", p["address"]),
            "id": tok("身份证", p["id"]),
        }

    payload = {
        "case_type": case["cause"],
        "parties": {
            "plaintiff": party_dict(case["plaintiff"]),
            "defendants": [party_dict(p) for p in case["defendants"]],
        },
        "claims": case["claims"],
        "agreement_policy": "一次性清偿；履行期限为调解协议生效之日起30日内；利息按诉请计算至实际清偿之日；诉讼费用由被告承担",
        "dates": {"agreement": AGREEMENT_DATE, "perform_by": PERFORM_DATE},
    }
    blob = json.dumps(payload, ensure_ascii=False)
    leaked = [s for s in secrets if s and s in blob]
    if leaked:
        raise RuntimeError(f"脱敏边界被突破，原文出现在待上传载荷中：{leaked}")
    return payload, secrets


class LocalModel:
    """规则版占位模型：真实接入时替换为 OpenAI-compatible 客户端即可。

    真实客户端也必须先调用 assert_boundary，且 response_format=json_object。
    """

    def __init__(self, secrets: list[str]):
        self.secrets = secrets

    def assert_boundary(self, payload: dict) -> None:
        blob = json.dumps(payload, ensure_ascii=False)
        leaked = [s for s in self.secrets if s and s in blob]
        if leaked:
            raise RuntimeError(f"拒绝调用模型：载荷包含敏感原文 {leaked}")

    def call(self, payload: dict) -> dict:
        self.assert_boundary(payload)
        p = payload["parties"]["plaintiff"]
        d = payload["parties"]["defendants"][0]
        c = payload["claims"]
        total = c["principal"] + c["interest"]
        clause = (
            f"一、被告{d['name']}欠原告{p['name']}借款本金{c['principal']}元、"
            f"利息{c['interest']}元（按全国银行间同业拆借中心公布的一年期贷款市场报价利率的四倍，"
            f"自{c['loan_date']}起计算至实际清偿之日止），共计{total}元；"
            f"于{payload['dates']['perform_by']}前一次性付清。\n"
            f"二、如被告{d['name']}未按约定足额履行，原告{p['name']}有权就全部剩余款项及利息"
            f"向人民法院申请强制执行。\n"
            f"三、原告{p['name']}自愿放弃其他诉讼请求。\n"
            f"四、上述调解协议自双方签字或盖章之日起生效。"
        )
        return {**payload, "agreement_text": clause}


def openai_compatible_call(base_url: str, api_key: str, model: str, payload: dict, secrets: list[str]) -> dict:
    """真实模型适配器（本原型不调用）。只发送脱敏后的 payload。"""
    import urllib.request

    blob = json.dumps(payload, ensure_ascii=False)
    leaked = [s for s in secrets if s and s in blob]
    if leaked:
        raise RuntimeError(f"拒绝调用模型：载荷包含敏感原文 {leaked}")
    body = json.dumps({
        "model": model,
        "messages": [
            {"role": "system", "content": "你是法律文书要素抽取器，只返回 JSON，不得猜测未给出的字段。"},
            {"role": "user", "content": blob},
        ],
        "response_format": {"type": "json_object"},
    }).encode("utf-8")
    req = urllib.request.Request(
        base_url.rstrip("/") + "/chat/completions",
        data=body,
        headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return json.loads(data["choices"][0]["message"]["content"])


def make_sfqd(slots: dict, vault: LocalVault) -> str:
    """按样例结构生成司法确认文书包；所有敏感值由本地 vault 还原。"""
    doc = Document()
    p = slots["parties"]["plaintiff"]
    d = slots["parties"]["defendants"][0]

    def add(text: str, style: str | None = None) -> None:
        para = doc.add_paragraph(style=style) if style else doc.add_paragraph()
        para.text = vault.restore(text)

    def party_line(label: str, who: dict) -> None:
        add(f"{label}：{who['name']}，{who['sex']}，{who['birth']}出生，{who['nation']}，"
            f"住所地{who['address']}，公民身份证号码：{who['id']}，联系电话：{who['phone']}。")

    add(ORG, "Heading 1")
    add("调解笔录", "Heading 1")
    add(f"案号：{CASE_NO}")
    add(f"案由：{slots['case_type']}")
    add(f"时间：{slots['dates']['agreement']}")
    add(f"地点：驻{COURT}诉讼服务中心调解室")
    add(f"调解员：{MEDIATOR}　记录员：{RECORDER}")
    party_line("申请人", p)
    party_line("被申请人", d)
    add(f"调解员：{ORG}接受{COURT}诉调对接中心委派，指定调解员{MEDIATOR}对本案进行先行调解。")
    add("调解员：现在开始调解，请申请人陈述诉讼请求、事实与理由。")
    add(f"申请人：要求被告偿还借款本金{slots['claims']['principal']}元及利息"
        f"{slots['claims']['interest']}元，并承担本案诉讼费用。")
    add("调解员：被申请人对申请人陈述是否有异议？")
    add("被申请人：无异议，属实。")
    add("调解员：经本调解组织调解，双方自愿达成如下协议：")
    for line in slots["agreement_text"].split("\n"):
        add(line)
    add("调解员：双方上述陈述是否属实？是否自愿达成协议？")
    add("均答：属实，自愿。")
    add("调解员：请双方核对笔录，如无异议，签字确认。")
    add("均答：核对了，无异议。")
    add(f"调解员：{MEDIATOR}　　　　年　月　日")
    add("申请人：　　　　　　　年　月　日")
    add("被申请人：　　　　　　年　月　日")

    add("调解协议书", "Heading 1")
    add(CASE_NO)
    party_line("申请人", p)
    party_line("被申请人", d)
    add(f"申请人{p['name']}与被申请人{d['name']}{CASE_NO}{slots['case_type']}一案，"
        f"经{ORG}主持调解，双方自愿达成调解协议如下：")
    for line in slots["agreement_text"].split("\n"):
        add(line)
    add("上述协议经本调解中心审查，予以确认。")
    add(f"{ORG}\n{slots['dates']['agreement']}")

    add("司法确认申请书", "Heading 1")
    party_line("申请人", p)
    party_line("被申请人", d)
    add(f"申请人{p['name']}与被申请人{d['name']}{slots['case_type']}一案，于{slots['dates']['agreement']}"
        f"经{ORG}调解员{MEDIATOR}主持调解达成一致。现共同请求{COURT}依法对上述协议予以司法确认。")
    add("此致")
    add(COURT)
    add("申请人：　　　　　　　被申请人：")
    add("年　月　日")

    add("司法确认承诺书", "Heading 1")
    add("一、所提交材料全部客观真实；")
    add("二、出于解决纠纷目的自愿达成协议，没有恶意串通、规避法律的行为；")
    add("三、本协议没有损害国家利益、社会公共利益和案外人合法权益；")
    add("四、如因本协议内容给他人造成损害，愿意承担相应法律责任。")
    add("承诺人：")
    add(f"{ORG}\n{slots['dates']['agreement']}")

    add("自动履行承诺书", "Heading 1")
    add(f"申请人{p['name']}与被申请人{d['name']}就{slots['case_type']}一案，双方自愿达成调解协议。"
        "本人承诺按约履行，如违反承诺，自愿承担相应法律责任。")
    add("承诺人：　　　　　　　年　月　日")

    add("保证书", "Heading 1")
    add(f"案号：{CASE_NO}　姓名：{p['name']}　本案诉讼地位：申请人　案由：{slots['case_type']}")
    add("我作为本案当事人，保证向法庭据实陈述。如有虚假陈述，愿意接受罚款、拘留乃至刑事处罚。")
    add("保证人（签名或捺印）：　　　　年　月　日")

    path = os.path.join(OUT, "sfqd_生成.docx")
    doc.save(path)
    return path


def col_num(letters: str) -> int:
    n = 0
    for ch in letters:
        n = n * 26 + (ord(ch) - 64)
    return n


def set_cell(xml: str, ref: str, value: str, numeric: bool = False) -> str:
    pattern = re.compile(r'<c r="' + re.escape(ref) + r'"([^>]*?)/>')
    if not pattern.search(xml):
        pattern = re.compile(r'<c r="' + re.escape(ref) + r'"([^>]*?)></c>')
    if numeric:
        repl = r'<c r="' + ref + r'"\1><v>' + str(value) + r'</v></c>'
    else:
        repl = r'<c r="' + ref + r'"\1 t="inlineStr"><is><t>' + xml_escape(str(value)) + r'</t></is></c>'
    new, n = pattern.subn(repl, xml, count=1)
    if n != 1:
        raise RuntimeError(f"未能写入单元格 {ref}")
    return new


def make_excel(slots: dict, start_no: int, vault: LocalVault) -> str:
    row = 4  # 第 2、3 行是模板原有示例，原型写到第 4 行
    p = slots["parties"]["plaintiff"]
    d = slots["parties"]["defendants"][0]

    def raw(token_value: str) -> str:
        return vault.restore(token_value)

    values = {
        "A": (start_no, True),
        "B": (slots["case_type"], False),
        "H": (slots["claims"]["principal"] + slots["claims"]["interest"], True),
        "AO": ("自然人", False),
        "AP": (raw(p["phone"]), False),
        "AQ": (raw(p["id"]), False),
        "AR": (raw(p["name"]), False),
        "AS": (raw(p["address"]), False),
        "BK": ("自然人", False),
        "BL": (raw(d["phone"]), False),
        "BM": (raw(d["id"]), False),
        "BN": (raw(d["name"]), False),
        "BO": (raw(d["address"]), False),
    }
    # 多被告依次填入 CG 起的每组 10 列；本原型只有一名被告。
    for idx, defendant in enumerate(slots["parties"]["defendants"][1:], start=2):
        base = col_num("CG") + (idx - 2) * 10
        # 列序号转回字母，保持与模板分组一致
        def letters(n: int) -> str:
            s = ""
            while n:
                n, r = divmod(n - 1, 26)
                s = chr(65 + r) + s
            return s
        group = [letters(base + k) for k in range(10)]
        mapping = [raw(defendant["name"]), "", raw(defendant["phone"]), raw(defendant["address"]),
                   "", "", raw(defendant["id"]), "", "", ""]
        for col, val in zip(group, mapping):
            if val:
                values[col] = (val, False)

    with zipfile.ZipFile(XLSX_TEMPLATE, "r") as zin:
        items = {name: zin.read(name) for name in zin.namelist()}
    xml = items["xl/worksheets/sheet1.xml"].decode("utf-8")
    for col, (val, numeric) in values.items():
        xml = set_cell(xml, f"{col}{row}", val, numeric)
    items["xl/worksheets/sheet1.xml"] = xml.encode("utf-8")

    path = os.path.join(OUT, "案管导入_生成.xlsx")
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zout:
        for name, data in items.items():
            zout.writestr(name, data)
    return path


def id_check(idno: str) -> bool:
    weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2]
    codes = "10X98765432"
    if not re.fullmatch(r"\d{17}[\dXx]", idno or ""):
        return False
    total = sum(int(c) * w for c, w in zip(idno[:17], weights))
    return codes[total % 11] == idno[17].upper()


def main() -> None:
    os.makedirs(OUT, exist_ok=True)
    case = extract_complaint()
    vault = LocalVault()
    payload, secrets = build_masked_payload(case, vault)

    model = LocalModel(secrets)
    slots = model.call(payload)

    with open(os.path.join(OUT, "发送给模型的脱敏载荷.json"), "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)

    docx_path = make_sfqd(slots, vault)
    xlsx_path = make_excel(slots, 1, vault)

    checks = [
        f"标的总额校验：本金 {slots['claims']['principal']} + 利息 {slots['claims']['interest']} "
        f"= {slots['claims']['principal'] + slots['claims']['interest']}，表头标的额 {slots['claims']['total']}",
        f"身份证校验位：原告 {id_check(case['plaintiff']['id'])}，被告 "
        f"{id_check(case['defendants'][0]['id'])}",
        f"手机号位数：原告 {len(case['plaintiff']['phone'])}，被告 {len(case['defendants'][0]['phone'])}",
        f"利率冲突：表格 {slots['claims']['rate_table'].strip()} / 叙述 {slots['claims']['rate_text']}（需人工确认）",
        "脱敏边界：发送给模型的载荷未包含任何姓名、身份证号、手机号、住址原文",
        f"生成文件：{docx_path}",
        f"生成文件：{xlsx_path}",
    ]
    report = os.path.join(OUT, "检查报告.txt")
    with open(report, "w", encoding="utf-8") as f:
        f.write("\n".join(checks) + "\n")
    print("\n".join(checks))


if __name__ == "__main__":
    main()
