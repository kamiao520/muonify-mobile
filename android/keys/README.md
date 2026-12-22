# 签名钥匙

`muonify-release.jks` 是这版内测包的签名钥匙，口令在 `keystore.properties`。

## 为什么必须留着

安卓只允许「同一把钥匙签的包」覆盖安装。钥匙丢了，后续版本只能改包名重装，
用户的播放记录、曲库授权、一起听设置全部作废。

## 备份三件套

1. `keys/muonify-release.jks`
2. `keys/keystore.properties`（口令）
3. 证书指纹，用来核对是不是同一把钥匙：

```bash
keytool -list -v -keystore keys/muonify-release.jks -alias muonify
```

## 参数

- 算法 RSA 4096，SHA384withRSA
- 有效期 10950 天（约 30 年）
- DN：`CN=Muonify Android, OU=Personal Build, O=Muonify, L=Beijing, ST=Beijing, C=CN`

## 换钥匙的代价

`applicationId` 不变的前提下，换钥匙 = 必须卸载重装。真要换，先把包名改成
`cc.melody.muonify.next` 之类的，让两个版本能并存，别让用户丢数据。
