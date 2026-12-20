package cn.qinggu.tts.credentials;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

/**
 * V2.0 M2 SecureCredentialStore 的Robolectric 单测（不依赖 AndroidKeyStore）：
 * 使用普通 AES-256 密钥验证 CredentialVault 的加密落盘 / 回读 / 删除 / 篡改拒绝。
 */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
public class CredentialVaultTest {

    private static SecretKey aesKey() throws Exception {
        KeyGenerator generator = KeyGenerator.getInstance("AES");
        generator.init(256);
        return generator.generateKey();
    }

    private static File tempVault() throws Exception {
        File f = File.createTempFile("qinggu-credential-vault", ".enc");
        f.delete();
        return f;
    }

    @Test
    public void putGetRemoveRoundtrip() throws Exception {
        File file = tempVault();
        CredentialVault vault = new CredentialVault(file, aesKey());
        vault.put("cred:provider-mimo-default", "sk-test-mimo");
        assertEquals("sk-test-mimo", vault.get("cred:provider-mimo-default"));
        assertEquals(1, vault.size());
        vault.remove("cred:provider-mimo-default");
        assertNull(vault.get("cred:provider-mimo-default"));
        assertEquals(0, vault.size());
    }

    @Test
    public void vaultFileNeverContainsPlaintext() throws Exception {
        File file = tempVault();
        CredentialVault vault = new CredentialVault(file, aesKey());
        vault.put("cred:x", "sk-plaintext-secret");
        byte[] disk = Files.readAllBytes(file.toPath());
        assertFalse(new String(disk, StandardCharsets.ISO_8859_1).contains("sk-plaintext-secret"));
        assertTrue(disk.length > 30);
    }

    @Test
    public void wrongKeyFailsToDecrypt() throws Exception {
        File file = tempVault();
        CredentialVault vault = new CredentialVault(file, aesKey());
        vault.put("cred:x", "sk-a");
        CredentialVault attacker = new CredentialVault(file, aesKey());
        try {
            attacker.get("cred:x");
            fail("wrong key must not decrypt");
        } catch (Exception expected) {
            // expected
        }
    }

    @Test
    public void jsonMapRoundtripPreservesMultipleRefs() throws Exception {
        File file = tempVault();
        CredentialVault vault = new CredentialVault(file, aesKey());
        vault.put("cred:a", "sk-a");
        vault.put("cred:b", "sk-b");
        JSONObject map = vault.load();
        assertEquals("sk-a", map.optString("cred:a"));
        assertEquals("sk-b", map.optString("cred:b"));
    }
}
