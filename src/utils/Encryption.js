const CryptoJS = require('crypto-js');

function encryptValueSixteen(value) {
  // const secretKey = 'YourSecretKey16';
  const secretKey = 'UnhTR45#@qwerGTD';
  const key = CryptoJS.enc.Utf8.parse(secretKey.padEnd(16).substring(0, 16));
  const iv = CryptoJS.lib.WordArray.random(16); 

  const encrypted = CryptoJS.AES.encrypt(value, key, {
    iv: iv,
    mode: CryptoJS.mode.CBC,
    padding: CryptoJS.pad.Pkcs7
  });

  const combined = iv.concat(encrypted.ciphertext);
  let base64 = CryptoJS.enc.Base64.stringify(combined);

  return base64.replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_'); 
}

module.exports = {
  encryptValueSixteen
};