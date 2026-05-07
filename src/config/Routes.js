{

// UMM-API-ENDPOINTS
  const UMM_GENERATE_CAPTCHA = "Captcha/generate";
  const UMM_VALIDATE_CAPTCHA = "Captcha/validate";
  // const get_emp_details = "TGeneralManagement/GetEmployeeBasicDetails";
  const get_emp_details = "TGeneralManagement/AuthenticateUser";
  const UMM_GET_USER_DETAILS = "User/GetUser";
  const SSO_GET_APPLICATION_LIST = "Application/GetAllApplicationList";
  // const UMM_GET_APP_URL = "Common/encrypt-decrypt"
   const UMM_GET_APP_URL = "Common/generate-app-access-url"
  const UMM_GetCompaniesAppByUser = "User/GetCompaniesAppByUser"







  module.exports = {
    UMM_GENERATE_CAPTCHA,
    UMM_VALIDATE_CAPTCHA,
    UMM_GET_USER_DETAILS,
    get_emp_details,
    UMM_GET_APP_URL,
    SSO_GET_APPLICATION_LIST,
    UMM_GetCompaniesAppByUser
  };




}