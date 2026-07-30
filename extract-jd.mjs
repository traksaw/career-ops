import { chromium } from 'playwright';

const url = 'https://salesforce.wd12.myworkdayjobs.com/External_Career_Site/job/Washington---Bellevue/Software-Engineering-SMTS--Enterprise-IAM_JR338885';

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();

  try {
    console.log('Navigating to job posting...');
    await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });

    // Wait a bit for any dynamic content to render
    await page.waitForTimeout(2000);

    // Get all the text content from the page
    const fullText = await page.evaluate(() => {
      return document.documentElement.innerText;
    });

    console.log(fullText);

  } catch (error) {
    console.error('Error:', error.message);
  } finally {
    await browser.close();
  }
})();
