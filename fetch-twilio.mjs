import { chromium } from 'playwright';

const url = 'https://jobs.twilio.com/careers/job/1099552459527';

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  
  try {
    await page.goto(url, { waitUntil: 'networkidle' });
    
    // Wait a bit for dynamic content
    await page.waitForTimeout(2000);
    
    const text = await page.evaluate(() => {
      return document.documentElement.innerText;
    });
    
    console.log(text);
  } catch (error) {
    console.error('Error:', error.message);
    process.exit(1);
  } finally {
    await browser.close();
  }
})();
